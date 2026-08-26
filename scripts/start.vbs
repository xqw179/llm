' local-llm-gateway 无窗口后台启动器
' 用法：双击本文件，或放入 Windows 启动文件夹实现开机自启
' 前提：已运行过一次 scripts\start.ps1 完成依赖安装和前端构建
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = scriptDir & "\start-background.ps1"

Set sh = CreateObject("WScript.Shell")
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & psScript & """"
sh.Run cmd, 0, False
Set sh = Nothing
