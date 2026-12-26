; Asks on uninstall whether settings go too. Recordings and clips are the user's own files and are never touched.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also remove WaveRoom's settings and saved sign-in data?$\r$\n$\r$\nYour recordings and clips in Videos stay where they are." /SD IDNO IDNO keepData
      RMDir /r "$APPDATA\WaveRoom"
    keepData:
  ${endIf}
!macroend
