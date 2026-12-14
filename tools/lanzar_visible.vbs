' Lanza un comando en una ventana visible normal de Windows (SW_SHOWNORMAL = 1)
' incluso cuando el proceso padre (node.exe) corre oculto en segundo plano.
Dim WshShell, cwd, cmd
Set WshShell = CreateObject("WScript.Shell")
If WScript.Arguments.Count >= 2 Then
    cwd = WScript.Arguments(0)
    cmd = WScript.Arguments(1)
    WshShell.CurrentDirectory = cwd
    WshShell.Run "cmd.exe /k " & cmd, 1, False
End If
