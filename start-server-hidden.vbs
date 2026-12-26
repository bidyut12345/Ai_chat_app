' ============================================================
'  Starts the RiSriGPT server with NO console window at all,
'  completely detached from the caller's console & Job Object.
'  Output goes to logs\server.log. Stop it with stop-server.bat.
'  Usage: cscript //nologo start-server-hidden.vbs [port]
' ============================================================
Option Explicit

Dim sh, fso, appDir, port, nodeExe, launchScript, cmdLine, launched
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

appDir = fso.GetParentFolderName(WScript.ScriptFullName)
port = "3000"
If WScript.Arguments.Count > 0 Then
  If Trim(WScript.Arguments(0)) <> "" Then port = Trim(WScript.Arguments(0))
End If

If Not fso.FolderExists(appDir & "\logs") Then fso.CreateFolder(appDir & "\logs")
If Not fso.FolderExists(appDir & "\data") Then fso.CreateFolder(appDir & "\data")

' Resolve node.exe explicitly so WMI Win32_Process.Create always finds it.
nodeExe = ""
On Error Resume Next
Dim whereExec, whereLine
Set whereExec = sh.Exec("cmd.exe /c where node.exe")
If Err.Number = 0 Then
  whereLine = Trim(whereExec.StdOut.ReadLine)
  If Len(whereLine) > 0 And fso.FileExists(whereLine) Then nodeExe = whereLine
End If
Err.Clear
On Error GoTo 0

If nodeExe = "" Then
  Dim cand, candidates
  candidates = Array( _
    "C:\nvm4w\nodejs\node.exe", _
    sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe"), _
    sh.ExpandEnvironmentStrings("%LOCALAPPDATA%\Programs\nodejs\node.exe") _
  )
  For Each cand In candidates
    If fso.FileExists(cand) Then
      nodeExe = cand
      Exit For
    End If
  Next
End If
If nodeExe = "" Then nodeExe = "node.exe"

launchScript = appDir & "\scripts\launch-server.mjs"
cmdLine = """" & nodeExe & """ """ & launchScript & """ " & port
If WScript.Arguments.Count > 1 Then
  If Trim(WScript.Arguments(1)) <> "" Then cmdLine = cmdLine & " """ & Trim(WScript.Arguments(1)) & """"
End If
If WScript.Arguments.Count > 2 Then
  If Trim(WScript.Arguments(2)) <> "" Then cmdLine = cmdLine & " """ & Trim(WScript.Arguments(2)) & """"
End If

' Primary path: WMI Win32_Process.Create starts node under WmiPrvSE.exe,
' completely outside the caller's terminal / Windows Job Object so closing
' restart-server.bat or an IDE terminal can never terminate the server.
launched = False
On Error Resume Next
Dim wmi, procClass, startupClass, startupCfg, pid, rc
Set wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2")
Set startupClass = wmi.Get("Win32_ProcessStartup")
Set startupCfg = startupClass.SpawnInstance_()
startupCfg.ShowWindow = 0
Set procClass = wmi.Get("Win32_Process")
rc = procClass.Create(cmdLine, appDir, startupCfg, pid)
If Err.Number = 0 And rc = 0 Then launched = True
Err.Clear
On Error GoTo 0

' Fallback if WMI is unavailable: launch scripts\launch-server.mjs hidden
' (which itself spawns node server\index.js with detached: true).
If Not launched Then
  sh.CurrentDirectory = appDir
  sh.Run cmdLine, 0, False
End If
