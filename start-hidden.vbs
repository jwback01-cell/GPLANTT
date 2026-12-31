' GPLAN local server - start without any window (runs in background)
' Runs local-server.mjs from the folder this file is in, so it works on any PC / any folder.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
nodeExe = "node"
pf = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
If fso.FileExists(pf) Then nodeExe = """" & pf & """"
sh.Run nodeExe & " local-server.mjs", 0, False
