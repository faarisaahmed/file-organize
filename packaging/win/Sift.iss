; The installer (Inno Setup 6.7: python tools/win_build.py installer). For the current user, without administrator rights.
#ifndef Version
  #error run it through tools/win_build.py
#endif
[Setup]
AppId={{6F0B0E0C-6E5B-4E3F-9C57-7D1E5B1F2A61}
AppName=Sift
AppVersion={#Version}
AppVerName=Sift
AppPublisher=Sift (open source, MIT)
AppPublisherURL=https://github.com/faarisaahmed/file-organize
VersionInfoVersion={#Version}
DefaultDirName={autopf}\Sift
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
DisableProgramGroupPage=yes
; no page to choose a folder; /DIR= still can (PrepareToInstall looks at it)
DisableDirPage=yes
UsePreviousAppDir=yes
WizardStyle=modern dynamic
SetupIconFile={#Root}\build\win\Sift.ico
UninstallDisplayIcon={app}\Sift.exe
UninstallDisplayName=Sift
OutputDir={#Root}\build\win
OutputBaseFilename=Sift-Setup-{#Version}-x64
Compression=lzma2/max
SolidCompression=yes
LZMAUseSeparateProcess=yes
ShowLanguageDialog=no

[Files]
Source: "{#Root}\build\win\dist\Sift\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Sift"; Filename: "{app}\Sift.exe"; AppUserModelID: "Sift.Sift"; Comment: "Find any file by what's in it"

[Run]
Filename: "{app}\Sift.exe"; Description: "Open Sift"; Flags: nowait postinstall skipifsilent

[Messages]
WelcomeLabel2=This installs Sift for you only. No administrator password is needed.%n%nSift finds your files by what is in them. Everything stays on this PC.

[Code]
const
  FileList = 'sift-files.txt';   // every file of the program, by tools/win_build.py; its first line says whose list it is

var
  Old: TArrayOfString;        // the list of the version that is there; empty: no Sift in this folder

procedure ReadOld();
begin
  SetArrayLength(Old, 0);
  if FileExists(ExpandConstant('{app}\Sift.exe')) and LoadStringsFromFile(ExpandConstant('{app}\') + FileList, Old) then
    if (GetArrayLength(Old) = 0) or (Old[0] <> 'Sift 6F0B0E0C-6E5B-4E3F-9C57-7D1E5B1F2A61') then
      SetArrayLength(Old, 0);
end;

function HasFiles(Dir: String): Boolean;
var
  F: TFindRec;
begin
  Result := False;
  if FindFirst(AddBackslash(Dir) + '*', F) then
    try
      repeat
        Result := (F.Name <> '.') and (F.Name <> '..');
      until Result or not FindNext(F);
    finally
      FindClose(F);
    end;
end;

// An update leaves nothing of the old version behind: exactly the files of its list go, never a folder with all that is in it.
procedure CurStepChanged(Step: TSetupStep);
var
  I, N: Integer;
begin
  if Step <> ssInstall then
    exit;
  N := 0;
  for I := 1 to GetArrayLength(Old) - 1 do
    if (Old[I] <> '') and (Pos('..', Old[I]) = 0) and (Pos(':', Old[I]) = 0) and (Copy(Old[I], 1, 1) <> '\') then
      if DeleteFile(ExpandConstant('{app}\') + Old[I]) then
        N := N + 1;
  Log('files of the old version removed: ' + IntToStr(N));
end;

function AskToQuit(): Boolean;
var
  Code: Integer;
begin
  Result := True;
  if CheckForMutexes('SiftAppRunning') and FileExists(ExpandConstant('{app}\Sift.exe')) then begin
    Log('asking the running Sift to quit');
    Exec(ExpandConstant('{app}\Sift.exe'), '--quit', '', SW_HIDE, ewWaitUntilTerminated, Code);
    Result := not CheckForMutexes('SiftAppRunning');
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  ReadOld();
  if (GetArrayLength(Old) = 0) and HasFiles(ExpandConstant('{app}')) and
     (CompareText(ExpandConstant('{app}'), ExpandConstant('{autopf}\Sift')) <> 0) then
    Result := 'There are other files in ' + ExpandConstant('{app}') + '. Sift needs a folder of its own: start its setup with /DIR= and a new or empty folder.'
  else if not AskToQuit() then
    Result := 'Sift is still running. Quit Sift, then try again.';
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
var
  Code: Integer;
  Data: String;
  Remove: Boolean;
begin
  if Step = usUninstall then begin
    if not AskToQuit() then begin
      SuppressibleMsgBox('Sift is still running. Quit Sift, then uninstall it again.', mbError, MB_OK, IDOK);
      Abort;
    end;
    Log('removing the container of the readers');
    Exec(ExpandConstant('{app}\Sift.exe'), '--remove-sandbox', '', SW_HIDE, ewWaitUntilTerminated, Code);
    Log('removed: ' + IntToStr(Code));
  end;
  if Step = usPostUninstall then begin
    Data := ExpandConstant('{localappdata}\Sift');
    if DirExists(Data) then begin
      Remove := ExpandConstant('{param:DeleteData|no}') = 'yes';
      if not Remove then
        Remove := SuppressibleMsgBox('Delete what Sift knows about your files as well?' + #13#10 + #13#10 +
          'This is the search index, your tags, saved searches, undo history and downloaded helpers. Your own files are not touched.' + #13#10 + #13#10 +
          'Choose No to keep it for a later installation.', mbConfirmation, MB_YESNO or MB_DEFBUTTON2, IDNO) = IDYES;
      if Remove then
        DelTree(Data, True, True, True);
    end;
  end;
end;
