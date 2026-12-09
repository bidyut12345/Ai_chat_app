"""Lightweight persistent Windows GPU & VRAM telemetry helper (DXGI + PDH).

Zero third-party dependencies — uses standard-library `ctypes` against Windows
`dxgi.dll` (64-bit hardware adapter name, LUID, DedicatedVideoMemory, SharedSystemMemory)
and `pdh.dll` (system-wide GPU Engine utilization % + GPU Adapter Memory dedicated/shared usage,
matching Windows Task Manager).

Protocol:
  - Reads newline-delimited commands on stdin ("sample" or "quit").
  - Writes one JSON object per line on stdout and flushes.
  - Exits cleanly when stdin closes.
"""
import ctypes
import ctypes.wintypes as wt
import json
import re
import sys
import time

PDH_FMT_DOUBLE = 0x00000200
PDH_MORE_DATA = 0x800007D2
PDH_CSTATUS_VALID_DATA = 0x00000000
PDH_CSTATUS_NEW_DATA = 0x00000001


class LUID(ctypes.Structure):
    _fields_ = [("LowPart", wt.DWORD), ("HighPart", wt.LONG)]


class DXGI_ADAPTER_DESC1(ctypes.Structure):
    _fields_ = [
        ("Description", ctypes.c_wchar * 128),
        ("VendorId", wt.UINT),
        ("DeviceId", wt.UINT),
        ("SubSysId", wt.UINT),
        ("Revision", wt.UINT),
        ("DedicatedVideoMemory", ctypes.c_size_t),
        ("DedicatedSystemMemory", ctypes.c_size_t),
        ("SharedSystemMemory", ctypes.c_size_t),
        ("AdapterLuid", LUID),
        ("Flags", wt.UINT),
    ]


class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wt.DWORD),
        ("Data2", wt.WORD),
        ("Data3", wt.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]


class PDH_FMT_COUNTERVALUE(ctypes.Structure):
    _fields_ = [
        ("CStatus", wt.DWORD),
        ("doubleValue", ctypes.c_double),
    ]


class PDH_FMT_COUNTERVALUE_ITEM_W(ctypes.Structure):
    _fields_ = [
        ("szName", wt.LPWSTR),
        ("FmtValue", PDH_FMT_COUNTERVALUE),
    ]


def _guid(s: str) -> GUID:
    h = s.strip("{}").replace("-", "")
    return GUID(
        int(h[0:8], 16),
        int(h[8:12], 16),
        int(h[12:16], 16),
        (ctypes.c_ubyte * 8)(*[int(h[16 + i * 2 : 18 + i * 2], 16) for i in range(8)]),
    )


def _vt(obj, idx, restype, *argtypes):
    vtbl = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    return ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(vtbl[idx])


def detect_primary_gpu():
    try:
        dxgi = ctypes.windll.dxgi
        iid_factory1 = _guid("770aae78-f26f-4dba-a829-253c83d1b387")
        factory = ctypes.c_void_p()
        if dxgi.CreateDXGIFactory1(ctypes.byref(iid_factory1), ctypes.byref(factory)) != 0:
            return None
        enum_adapters1 = _vt(factory, 12, ctypes.c_long, wt.UINT, ctypes.POINTER(ctypes.c_void_p))
        seen = set()
        candidates = []
        for i in range(16):
            ad = ctypes.c_void_p()
            if enum_adapters1(factory, i, ctypes.byref(ad)) != 0:
                break
            desc = DXGI_ADAPTER_DESC1()
            _vt(ad, 10, ctypes.c_long, ctypes.POINTER(DXGI_ADAPTER_DESC1))(ad, ctypes.byref(desc))
            _vt(ad, 2, wt.ULONG)(ad)
            if desc.Flags & 2:  # DXGI_ADAPTER_FLAG_SOFTWARE (WARP)
                continue
            hi = desc.AdapterLuid.HighPart & 0xFFFFFFFF
            lo = desc.AdapterLuid.LowPart & 0xFFFFFFFF
            luid = f"luid_0x{hi:08x}_0x{lo:08x}"
            if luid in seen:
                continue
            seen.add(luid)
            candidates.append({
                "name": str(desc.Description).strip(),
                "luid": luid,
                "dedicated_total": int(desc.DedicatedVideoMemory),
                "shared_total": int(desc.SharedSystemMemory),
            })
        _vt(factory, 2, wt.ULONG)(factory)
        if not candidates:
            return None
        candidates.sort(key=lambda c: (c["dedicated_total"], c["shared_total"]), reverse=True)
        return candidates[0]
    except Exception:
        return None


class D3DKMT_OPENADAPTERFROMLUID(ctypes.Structure):
    _fields_ = [("AdapterLuid", LUID), ("hAdapter", wt.UINT)]


class D3DKMT_ADAPTER_PERFDATA(ctypes.Structure):
    _fields_ = [
        ("PhysicalAdapterIndex", wt.UINT),
        ("MemoryFrequency", ctypes.c_uint64),
        ("MaxMemoryFrequency", ctypes.c_uint64),
        ("MaxMemoryFrequencyOC", ctypes.c_uint64),
        ("MemoryBandwidth", ctypes.c_uint64),
        ("PCIEBandwidth", ctypes.c_uint64),
        ("FanRPM", wt.UINT),
        ("Power", wt.UINT),
        ("Temperature", wt.UINT),  # tenths of a degree Celsius (same source as Windows Task Manager)
        ("PowerStateOverride", ctypes.c_ubyte),
    ]


class D3DKMT_QUERYADAPTERINFO(ctypes.Structure):
    _fields_ = [
        ("hAdapter", wt.UINT),
        ("Type", wt.UINT),
        ("pPrivateDriverData", ctypes.c_void_p),
        ("PrivateDriverDataSize", wt.UINT),
    ]


class D3DKMT_CLOSEADAPTER(ctypes.Structure):
    _fields_ = [("hAdapter", wt.UINT)]


KMTQAITYPE_ADAPTERPERFDATA = 62


def _parse_luid(luid_str: str):
    try:
        parts = luid_str.lower().split("_")
        if len(parts) != 3 or parts[0] != "luid":
            return None
        hi = int(parts[1], 16)
        lo = int(parts[2], 16)
        if hi >= 0x80000000:
            hi -= 0x100000000
        return LUID(lo, hi)
    except Exception:
        return None


def _pick_cpu_temp_c(tz_items):
    """Select the best CPU/package temperature (in C) from PDH Thermal Zone Kelvin readings."""
    readings = []
    for inst, kelvin in tz_items:
        c = float(kelvin) - 273.15
        if 0.0 < c < 135.0:
            readings.append((inst, c))
    if not readings:
        return None
    # Filter out static/dummy ~20C chassis zones (293K) when real active sensors exist
    active = [(n, c) for n, c in readings if c > 22.0]
    pool = active if active else readings
    # Prefer zones whose ACPI name indicates CPU/package thermal zone
    preferred = [c for n, c in pool if any(k in n for k in ("thrm", "cpu", "pkg", "tctl", "core", "soc", "tz00"))]
    if preferred:
        return round(max(preferred), 1)
    return round(max(c for _, c in pool), 1)


class PdhGpuReader:
    def __init__(self, primary_gpu):
        self.gpu = primary_gpu
        self.pdh = ctypes.windll.pdh
        self.gdi = ctypes.windll.gdi32
        self.query = ctypes.c_void_p()
        self.c_eng = ctypes.c_void_p()
        self.c_ded = ctypes.c_void_p()
        self.c_shr = ctypes.c_void_p()
        self.c_tz = ctypes.c_void_p()
        self.d3d_adapter = 0
        self.ok = False

        if self.pdh.PdhOpenQueryW(None, 0, ctypes.byref(self.query)) != 0:
            return
        self.pdh.PdhAddEnglishCounterW.argtypes = [ctypes.c_void_p, wt.LPCWSTR, ctypes.c_size_t, ctypes.POINTER(ctypes.c_void_p)]
        self.pdh.PdhAddEnglishCounterW.restype = wt.DWORD
        self.pdh.PdhCollectQueryData.argtypes = [ctypes.c_void_p]
        self.pdh.PdhCollectQueryData.restype = wt.DWORD
        self.pdh.PdhGetFormattedCounterArrayW.argtypes = [
            ctypes.c_void_p,
            wt.DWORD,
            ctypes.POINTER(wt.DWORD),
            ctypes.POINTER(wt.DWORD),
            ctypes.c_void_p,
        ]
        self.pdh.PdhGetFormattedCounterArrayW.restype = wt.DWORD

        r1 = self.pdh.PdhAddEnglishCounterW(self.query, r"\GPU Engine(*)\Utilization Percentage", 0, ctypes.byref(self.c_eng))
        r2 = self.pdh.PdhAddEnglishCounterW(self.query, r"\GPU Adapter Memory(*)\Dedicated Usage", 0, ctypes.byref(self.c_ded))
        r3 = self.pdh.PdhAddEnglishCounterW(self.query, r"\GPU Adapter Memory(*)\Shared Usage", 0, ctypes.byref(self.c_shr))
        r4 = self.pdh.PdhAddEnglishCounterW(self.query, r"\Thermal Zone Information(*)\Temperature", 0, ctypes.byref(self.c_tz))
        if r1 == 0 or r2 == 0 or r3 == 0 or r4 == 0:
            self.ok = True
            self.pdh.PdhCollectQueryData(self.query)

        # Open D3DKMT adapter handle once for live GPU temperature (same source as Task Manager)
        luid_struct = _parse_luid((primary_gpu or {}).get("luid", ""))
        if luid_struct is not None:
            try:
                op = D3DKMT_OPENADAPTERFROMLUID(luid_struct, 0)
                if self.gdi.D3DKMTOpenAdapterFromLuid(ctypes.byref(op)) == 0 and op.hAdapter:
                    self.d3d_adapter = op.hAdapter
            except Exception:
                self.d3d_adapter = 0

    def _read_gpu_temp_c(self):
        if not self.d3d_adapter:
            return None
        try:
            pd = D3DKMT_ADAPTER_PERFDATA()
            qai = D3DKMT_QUERYADAPTERINFO(
                self.d3d_adapter,
                KMTQAITYPE_ADAPTERPERFDATA,
                ctypes.addressof(pd),
                ctypes.sizeof(pd),
            )
            if self.gdi.D3DKMTQueryAdapterInfo(ctypes.byref(qai)) == 0 and pd.Temperature > 0:
                c = pd.Temperature / 10.0
                if 0.0 < c < 150.0:
                    return round(c, 1)
        except Exception:
            pass
        return None

    def _read_array(self, counter):
        if not counter or not counter.value:
            return []
        buf_size = wt.DWORD(0)
        item_count = wt.DWORD(0)
        rc = self.pdh.PdhGetFormattedCounterArrayW(
            counter, PDH_FMT_DOUBLE, ctypes.byref(buf_size), ctypes.byref(item_count), None
        )
        if rc != PDH_MORE_DATA or buf_size.value == 0:
            return []
        raw = ctypes.create_string_buffer(buf_size.value)
        rc = self.pdh.PdhGetFormattedCounterArrayW(
            counter, PDH_FMT_DOUBLE, ctypes.byref(buf_size), ctypes.byref(item_count), raw
        )
        if rc != 0 or item_count.value == 0:
            return []
        arr = ctypes.cast(raw, ctypes.POINTER(PDH_FMT_COUNTERVALUE_ITEM_W))
        out = []
        for i in range(item_count.value):
            st = arr[i].FmtValue.CStatus
            if st in (PDH_CSTATUS_VALID_DATA, PDH_CSTATUS_NEW_DATA):
                name = arr[i].szName or ""
                val = float(arr[i].FmtValue.doubleValue)
                out.append((name.lower(), val))
        return out

    def sample(self):
        if not self.ok:
            return {"available": False}
        self.pdh.PdhCollectQueryData(self.query)
        luid = (self.gpu or {}).get("luid", "").lower()

        # 1. GPU Utilization % (sum across PIDs per physical engine, take max across engines)
        eng_items = self._read_array(self.c_eng)
        per_engine = {}
        for inst, val in eng_items:
            if luid and luid not in inst:
                continue
            key = re.sub(r"^pid_\d+_", "", inst)
            per_engine[key] = per_engine.get(key, 0.0) + max(0.0, val)
        if not per_engine and eng_items:
            for inst, val in eng_items:
                key = re.sub(r"^pid_\d+_", "", inst)
                per_engine[key] = per_engine.get(key, 0.0) + max(0.0, val)
        util_pct = min(100.0, max(per_engine.values())) if per_engine else 0.0

        # 2. Dedicated & Shared GPU Memory usage (bytes)
        ded_items = self._read_array(self.c_ded)
        shr_items = self._read_array(self.c_shr)

        def pick_mem(items):
            if luid:
                matched = [v for n, v in items if luid in n]
                if matched:
                    return max(matched)
            return max((v for _, v in items), default=0.0)

        ded_used = max(0.0, pick_mem(ded_items))
        shr_used = max(0.0, pick_mem(shr_items))
        ded_total = int((self.gpu or {}).get("dedicated_total") or 0)
        shr_total = int((self.gpu or {}).get("shared_total") or 0)

        # On small integrated GPUs with tiny dedicated carve-out (<= 512MB), report combined VRAM
        if ded_total > 0 and ded_total <= 512 * 1024 * 1024 and shr_total > 0:
            vram_used = ded_used + shr_used
            vram_total = ded_total + shr_total
        elif ded_total > 0:
            vram_used = ded_used
            vram_total = ded_total
        else:
            vram_used = shr_used
            vram_total = shr_total

        vram_pct = min(100.0, (vram_used / vram_total) * 100.0) if vram_total > 0 else 0.0
        gpu_temp_c = self._read_gpu_temp_c()
        cpu_temp_c = _pick_cpu_temp_c(self._read_array(self.c_tz))
        out = {
            "available": bool(self.gpu or eng_items or ded_items),
            "name": (self.gpu or {}).get("name") or "GPU",
            "utilization_percent": round(util_pct, 1),
            "vram_used_bytes": int(round(vram_used)),
            "vram_total_bytes": int(vram_total),
            "vram_percent": round(vram_pct, 1),
            "shared_used_bytes": int(round(shr_used)),
            "shared_total_bytes": int(shr_total),
            "source": "windows-pdh-dxgi",
        }
        if gpu_temp_c is not None:
            out["temperature_c"] = round(gpu_temp_c)
        if cpu_temp_c is not None:
            out["cpu_temperature_c"] = round(cpu_temp_c)
        return out

    def close(self):
        if self.d3d_adapter:
            try:
                cl = D3DKMT_CLOSEADAPTER(self.d3d_adapter)
                self.gdi.D3DKMTCloseAdapter(ctypes.byref(cl))
            except Exception:
                pass
            self.d3d_adapter = 0
        if self.query and self.query.value:
            try:
                self.pdh.PdhCloseQuery(self.query)
            except Exception:
                pass


def main():
    gpu = detect_primary_gpu()
    reader = PdhGpuReader(gpu)
    # Brief warm-up wait so the very first requested sample has a real PDH delta
    time.sleep(0.12)
    try:
        for line in sys.stdin:
            cmd = line.strip().lower()
            if cmd == "quit":
                break
            if not cmd:
                continue
            try:
                data = reader.sample()
            except Exception as exc:
                data = {"available": False, "error": str(exc)}
            sys.stdout.write(json.dumps(data) + "\n")
            sys.stdout.flush()
    finally:
        reader.close()


if __name__ == "__main__":
    main()
