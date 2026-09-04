' local-llm-gateway silent background launcher.
' Usage: double-click this file, or put a shortcut in the Startup folder.
' Prerequisite: run scripts\start-with-proxy.ps1 once to install deps and build the UI.
' NOTE: keep this file ASCII-only -- VBScript is read as ANSI/GBK and
' non-ASCII comments corrupt parsing (same class of issue as the .bat/.ps1 traps).
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = scriptDir & "\start-with-proxy.ps1"

Set sh = CreateObject("WScript.Shell")
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & psScript & """ -Background -Proxy ""http://127.0.0.1:10808"""
sh.Run cmd, 0, False
Set sh = Nothing
