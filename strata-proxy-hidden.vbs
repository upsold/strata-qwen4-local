Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
proxyPath = fso.BuildPath(scriptDir, "strata-proxy.mjs")
shell.Run "node.exe """ & proxyPath & """", 0, True
