; ============================================================
; EdgeTodo 安装向导脚本（Inno Setup 6）
; 构建顺序：先 npm run dist 生成 dist\win-unpacked\EdgeTodo.exe，
; 再用 ISCC 编译本文件 → dist\EdgeTodo-Setup-<版本>.exe
; ============================================================

#define MyAppName "EdgeTodo"
#define MyAppExeName "EdgeTodo.exe"
; 版本号直接从刚构建出的应用 exe 读取，和 package.json 自动保持一致
#define RawVer GetVersionNumbersString("dist\win-unpacked\" + MyAppExeName)
; exe 版本返回四段（如 0.2.0.0），截掉第四段只留 x.y.z（只用 ISPP 原生的 Pos/Copy）
#define Dot1 Pos(".", RawVer)
#define Rest2 Copy(RawVer, Dot1 + 1, 255)
#define Dot2 Pos(".", Rest2)
#define Rest3 Copy(RawVer, Dot1 + Dot2 + 1, 255)
#define Dot3 Pos(".", Rest3)
#if Dot3 > 0
  #define MyAppVersion Copy(RawVer, 1, Dot1 + Dot2 + Dot3 - 1)
#else
  #define MyAppVersion RawVer
#endif

#define MyAppPublisher "Sunpigig"
#define MyAppURL "https://github.com/culture-pig/edge-todo"

[Setup]
; AppId 是升级/卸载识别的唯一标识，发布后永远不要改
AppId=com.sunpigig.edge-todo
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
LicenseFile=LICENSE
; 安装时让用户选择「仅为我 / 所有用户」：
; admin 打底 + overrides=dialog → 向导第一页出现用户范围选择，选“所有用户”才弹 UAC
PrivilegesRequired=admin
PrivilegesRequiredOverridesAllowed=dialog commandline
; 允许用户自选安装路径
DisableDirPage=no
UninstallDisplayName={#MyAppName}
UninstallDisplayIcon={app}\{#MyAppExeName}
SetupIconFile=build\icon.ico
OutputDir=dist
OutputBaseFilename={#MyAppName}-Setup-{#MyAppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
; 中文向导；若编译机缺少 ChineseSimplified.isl 则回退英文
#define HasChinese() FileExists(CompilerPath + "Languages\ChineseSimplified.isl") || FileExists(CompilerPath + "\Languages\ChineseSimplified.isl")
#if HasChinese
Name: "zh"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
#else
Name: "zh"; MessagesFile: "compiler:Default.isl"
#endif
Name: "en"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
; 整个 win-unpacked 打进安装包（含 app.asar、Electron 运行时、EdgeTodo.exe）
Source: "dist\win-unpacked\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"

[Run]
; 安装完成页勾选「运行 EdgeTodo」——这就是安装后的启动程序
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; 卸载只删程序本体；用户数据在 %AppData%\EdgeTodo，默认保留（重装不丢待办）
