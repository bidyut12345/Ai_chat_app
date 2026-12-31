import 'package:material_ui/material_ui.dart';

class RiSriColors extends ThemeExtension<RiSriColors> {
  final Color bg;
  final Color surface;
  final Color surfaceAlt;
  final Color border;
  final Color accent;
  final Color text;
  final Color muted;
  final Color userBubble;
  final Color codeBg;
  final Color danger;
  final Color warning;
  final Color info;
  final Color success;
  final Color diffAddBg;
  final Color diffAddText;
  final Color diffRemBg;
  final Color diffRemText;

  const RiSriColors({
    required this.bg,
    required this.surface,
    required this.surfaceAlt,
    required this.border,
    required this.accent,
    required this.text,
    required this.muted,
    required this.userBubble,
    required this.codeBg,
    required this.danger,
    required this.warning,
    required this.info,
    required this.success,
    required this.diffAddBg,
    required this.diffAddText,
    required this.diffRemBg,
    required this.diffRemText,
  });

  static const dark = RiSriColors(
    bg: Color(0xFF171717),
    surface: Color(0xFF212121),
    surfaceAlt: Color(0xFF2C2C2C),
    border: Color(0xFF3A3A3A),
    accent: Color(0xFF10A37F),
    text: Color(0xFFECECEC),
    muted: Color(0xFF9B9B9B),
    userBubble: Color(0xFF2F2F2F),
    codeBg: Color(0xFF121214),
    danger: Color(0xFFEF4444),
    warning: Color(0xFFF59E0B),
    info: Color(0xFF3B82F6),
    success: Color(0xFF10A37F),
    diffAddBg: Color(0x3310A37F),
    diffAddText: Color(0xFF6EE7B7),
    diffRemBg: Color(0x33EF4444),
    diffRemText: Color(0xFFFCA5A5),
  );

  static const light = RiSriColors(
    bg: Color(0xFFF6F6F8),
    surface: Color(0xFFFFFFFF),
    surfaceAlt: Color(0xFFF0F0F3),
    border: Color(0xFFDCDCE2),
    accent: Color(0xFF0E9070),
    text: Color(0xFF18181B),
    muted: Color(0xFF666670),
    userBubble: Color(0xFFE9EBEF),
    codeBg: Color(0xFFF4F4F6),
    danger: Color(0xFFDC2626),
    warning: Color(0xFFD97706),
    info: Color(0xFF2563EB),
    success: Color(0xFF0E9070),
    diffAddBg: Color(0x2610A37F),
    diffAddText: Color(0xFF047857),
    diffRemBg: Color(0x26DC2626),
    diffRemText: Color(0xFFB91C1C),
  );

  @override
  RiSriColors copyWith({
    Color? bg,
    Color? surface,
    Color? surfaceAlt,
    Color? border,
    Color? accent,
    Color? text,
    Color? muted,
    Color? userBubble,
    Color? codeBg,
    Color? danger,
    Color? warning,
    Color? info,
    Color? success,
    Color? diffAddBg,
    Color? diffAddText,
    Color? diffRemBg,
    Color? diffRemText,
  }) {
    return RiSriColors(
      bg: bg ?? this.bg,
      surface: surface ?? this.surface,
      surfaceAlt: surfaceAlt ?? this.surfaceAlt,
      border: border ?? this.border,
      accent: accent ?? this.accent,
      text: text ?? this.text,
      muted: muted ?? this.muted,
      userBubble: userBubble ?? this.userBubble,
      codeBg: codeBg ?? this.codeBg,
      danger: danger ?? this.danger,
      warning: warning ?? this.warning,
      info: info ?? this.info,
      success: success ?? this.success,
      diffAddBg: diffAddBg ?? this.diffAddBg,
      diffAddText: diffAddText ?? this.diffAddText,
      diffRemBg: diffRemBg ?? this.diffRemBg,
      diffRemText: diffRemText ?? this.diffRemText,
    );
  }

  @override
  RiSriColors lerp(ThemeExtension<RiSriColors>? other, double t) {
    if (other is! RiSriColors) return this;
    return RiSriColors(
      bg: Color.lerp(bg, other.bg, t)!,
      surface: Color.lerp(surface, other.surface, t)!,
      surfaceAlt: Color.lerp(surfaceAlt, other.surfaceAlt, t)!,
      border: Color.lerp(border, other.border, t)!,
      accent: Color.lerp(accent, other.accent, t)!,
      text: Color.lerp(text, other.text, t)!,
      muted: Color.lerp(muted, other.muted, t)!,
      userBubble: Color.lerp(userBubble, other.userBubble, t)!,
      codeBg: Color.lerp(codeBg, other.codeBg, t)!,
      danger: Color.lerp(danger, other.danger, t)!,
      warning: Color.lerp(warning, other.warning, t)!,
      info: Color.lerp(info, other.info, t)!,
      success: Color.lerp(success, other.success, t)!,
      diffAddBg: Color.lerp(diffAddBg, other.diffAddBg, t)!,
      diffAddText: Color.lerp(diffAddText, other.diffAddText, t)!,
      diffRemBg: Color.lerp(diffRemBg, other.diffRemBg, t)!,
      diffRemText: Color.lerp(diffRemText, other.diffRemText, t)!,
    );
  }
}

extension RiSriThemeX on BuildContext {
  RiSriColors get rc => Theme.of(this).extension<RiSriColors>() ?? RiSriColors.dark;
}

class AppTheme {
  static ThemeData build(Brightness brightness) {
    final isDark = brightness == Brightness.dark;
    final c = isDark ? RiSriColors.dark : RiSriColors.light;

    final scheme = ColorScheme.fromSeed(
      seedColor: c.accent,
      brightness: brightness,
      primary: c.accent,
      surface: c.surface,
      error: c.danger,
    );

    return ThemeData(
      useMaterial3: true,
      brightness: brightness,
      colorScheme: scheme,
      scaffoldBackgroundColor: c.surface,
      cardColor: c.surfaceAlt,
      dividerColor: c.border,
      extensions: [c],
      appBarTheme: AppBarTheme(
        backgroundColor: c.surface,
        foregroundColor: c.text,
        elevation: 0,
        scrolledUnderElevation: 0,
        surfaceTintColor: Colors.transparent,
        titleTextStyle: TextStyle(
          color: c.text,
          fontSize: 16,
          fontWeight: FontWeight.w600,
        ),
      ),
      drawerTheme: DrawerThemeData(
        backgroundColor: c.bg,
        surfaceTintColor: Colors.transparent,
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: c.surface,
        surfaceTintColor: Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: BorderSide(color: c.border),
        ),
      ),
      bottomSheetTheme: BottomSheetThemeData(
        backgroundColor: c.surface,
        surfaceTintColor: Colors.transparent,
        shape: const RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: c.surfaceAlt,
        contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: c.border),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: c.border),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: c.accent, width: 1.5),
        ),
        hintStyle: TextStyle(color: c.muted, fontSize: 14),
        labelStyle: TextStyle(color: c.muted, fontSize: 13),
      ),
      snackBarTheme: SnackBarThemeData(
        backgroundColor: isDark ? const Color(0xFF333338) : const Color(0xFF1F1F24),
        contentTextStyle: const TextStyle(color: Colors.white, fontSize: 13),
        behavior: SnackBarBehavior.floating,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
      chipTheme: ChipThemeData(
        backgroundColor: c.surfaceAlt,
        selectedColor: c.accent.withValues(alpha: 0.22),
        side: BorderSide(color: c.border),
        labelStyle: TextStyle(color: c.text, fontSize: 12),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
      ),
    );
  }
}
