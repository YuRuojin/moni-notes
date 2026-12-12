import { common } from '@kit.AbilityKit';
import { fileUri, picker } from '@kit.CoreFileKit';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { uiMaterial } from '@kit.ArkUI';
import { MoniNote, MoniPalette } from '../model/MoniModels';
import { MoniSettingValues } from '../model/MoniSettingValues';
import { MoniSyncChange, MoniSyncProfile, MoniSyncProgress, MoniSyncStatus } from '../model/MoniSyncModels';
import { moniVault } from '../data/MoniVault';
import { MoniSettings } from '../data/MoniSettings';
import { analyzeMoniMarkdown, moniBacklinks, MoniAnalysis, MoniBacklink } from '../data/MoniMarkdownAnalysis';
import { MoniSyncHandlers, moniSync } from '../data/MoniSyncService';
import { MoniBackdrop, MoniIconButton } from '../components/MoniControls';
import { MoniLibrary } from '../components/MoniLibrary';
import { MoniEditor } from '../components/MoniEditor';
import { MoniSettingsPanel } from '../components/MoniSettingsPanel';
import { MoniInfoPanel } from '../components/MoniInfoPanel';
import { moniFormatTime } from '../components/MoniSyncPanel';

@Entry
@Component
struct Index {
  @State palette: MoniPalette = MoniPalette.immersive();
  @State settingValues: MoniSettingValues = new MoniSettingValues();
  @State themeName: string = 'immersive';
  @State dotsVisible: boolean = false;
  @State notes: MoniNote[] = [];
  @State activeNote: MoniNote = new MoniNote('', '', '', 0, 0);
  @State hasActiveNote: boolean = false;
  @State draft: string = '';
  @State savedLabel: string = '本地';
  @State loading: boolean = true;
  @State wideLayout: boolean = false;
  @State libraryOpen: boolean = false;
  @State settingsOpen: boolean = false;
  @State infoOpen: boolean = false;
  @State analysis: MoniAnalysis = new MoniAnalysis([], []);
  @State backlinks: MoniBacklink[] = [];
  @State analysisError: string = '';
  @State analysisLoading: boolean = false;
  @State revealPosition: number = -1;
  @State syncStatus: MoniSyncStatus = new MoniSyncStatus();
  @State syncProgress: MoniSyncProgress = new MoniSyncProgress('', 0, 0, '');
  @State syncProfile: MoniSyncProfile = new MoniSyncProfile('', '', '', false);
  @State syncPasswordSaved: boolean = false;
  @State syncTestResult: string = '';
  @State syncTesting: boolean = false;
  private pathStack: NavPathStack = new NavPathStack();
  private settings: MoniSettings | undefined = undefined;
  private saveTimer: number = -1;
  private saveChain: Promise<void> = Promise.resolve();

  aboutToAppear(): void {
    registerHarmonyBackgroundSaver(async (): Promise<void> => {
      moniSync.stopPolling();
      await this.saveDraft();
    });
    registerHarmonyForegroundHandler((): void => {
      if (this.syncStatus.configured) {
        moniSync.startPolling();
      }
    });
    this.bootstrap();
  }

  aboutToDisappear(): void {
    this.saveDraft();
  }

  onBackPress(): boolean | void {
    if (this.libraryOpen) {
      this.libraryOpen = false;
      return true;
    }
    return false;
  }

  private async bootstrap(): Promise<void> {
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    await moniVault.initialize(context);
    this.settings = new MoniSettings(context);
    await moniVault.seedIfFresh();
    this.applySettingValues(this.settings.values());
    this.notes = await moniVault.listNotes();
    const lastPath: string = this.settings.lastNotePath();
    const remembered: MoniNote | undefined = this.notes.find((note: MoniNote): boolean => note.relativePath === lastPath);
    const initial: MoniNote | undefined = remembered ?? this.notes[0];
    if (initial !== undefined) {
      this.setActive(initial);
    }
    this.loading = false;
    await this.configureSync(context);
  }

  private async configureSync(context: common.UIAbilityContext): Promise<void> {
    const handlers: MoniSyncHandlers = new MoniSyncHandlers();
    handlers.flushDraft = async (): Promise<void> => {
      await this.saveDraft();
    };
    handlers.beforeLocalChange = async (relativePath: string): Promise<void> => {
      if (this.isActive(relativePath)) {
        await this.saveDraft();
      }
    };
    handlers.isActiveNote = (relativePath: string): boolean => this.isActive(relativePath);
    handlers.replaceActiveDraft = (relativePath: string, content: string): void => {
      if (this.isActive(relativePath)) {
        this.draft = content;
        this.activeNote.content = content;
        this.savedLabel = '已同步';
      }
    };
    handlers.onProgress = (progress: MoniSyncProgress): void => {
      this.syncProgress = progress;
    };
    handlers.onStatus = (status: MoniSyncStatus): void => {
      this.syncStatus = status;
      this.syncProgress = new MoniSyncProgress('', 0, 0, '');
    };
    handlers.onChanges = (changes: MoniSyncChange[]): void => {
      this.applySyncChanges(changes);
    };
    moniSync.configure(context, handlers);
    this.syncProfile = moniSync.profile();
    try {
      this.syncPasswordSaved = await moniSync.hasPassword();
    } catch (error) {
      this.syncTestResult = (error as Error).message;
    }
    if (this.syncStatus.configured) {
      moniSync.startPolling();
    }
  }

  private isActive(relativePath: string): boolean {
    return this.hasActiveNote && this.activeNote.relativePath === relativePath;
  }

  // 同步改动过的本地文件反映到笔记列表；正在编辑的笔记被删除或重命名时切换编辑对象
  private async applySyncChanges(changes: MoniSyncChange[]): Promise<void> {
    const activePath: string = this.activeNote.relativePath;
    const affected: MoniSyncChange | undefined = changes.find((change: MoniSyncChange): boolean =>
      change.relativePath === activePath);
    let notes: MoniNote[];
    try {
      notes = await moniVault.listNotes();
    } catch (error) {
      this.toast(`同步后无法读取笔记列表：${(error as Error).message}`);
      return;
    }
    this.notes = notes;
    if (affected === undefined || !this.hasActiveNote) {
      return;
    }
    const moved: MoniNote | undefined = notes.find((note: MoniNote): boolean => note.relativePath === affected.targetPath);
    if (affected.kind === 'renamed' && moved !== undefined) {
      this.activeNote = moved.copy();
      this.settings?.saveLastNote(moved.relativePath);
    } else if (affected.kind === 'deleted') {
      if (notes.length > 0) {
        this.setActive(notes[0]);
      } else {
        this.hasActiveNote = false;
        this.draft = '';
        this.settings?.saveLastNote('');
      }
    }
  }

  private syncSubtitle(): string {
    if (!this.syncStatus.configured) {
      return 'Moni Notes · 本地';
    }
    if (this.syncStatus.state === 'synced') {
      return `已同步 · ${moniFormatTime(this.syncStatus.lastSyncedAt).substring(5)}`;
    }
    if (this.syncStatus.state === 'syncing') {
      return '正在同步';
    }
    if (this.syncStatus.state === 'failed') {
      return '同步失败';
    }
    return '等待首次同步';
  }

  private syncTagLabel(): string {
    if (!this.syncStatus.configured) {
      return '本地';
    }
    if (this.syncStatus.state === 'synced') {
      return '已同步';
    }
    if (this.syncStatus.state === 'syncing') {
      return '同步中';
    }
    if (this.syncStatus.state === 'failed') {
      return '同步失败';
    }
    return '待同步';
  }

  private settingsDetail(): string {
    return this.syncStatus.configured ? this.syncSubtitle() : '外观、编辑、数据与同步';
  }

  private async saveSyncProfile(profile: MoniSyncProfile, password: string | undefined): Promise<void> {
    this.syncTestResult = '';
    try {
      await moniSync.saveProfile(profile, password);
      this.syncProfile = moniSync.profile();
      this.syncPasswordSaved = await moniSync.hasPassword();
      moniSync.startPolling();
    } catch (error) {
      this.syncTestResult = (error as Error).message;
    }
  }

  private async testSyncConnection(profile: MoniSyncProfile, password: string | undefined): Promise<void> {
    this.syncTesting = true;
    this.syncTestResult = '';
    try {
      this.syncTestResult = await moniSync.testConnection(profile, password);
    } catch (error) {
      this.syncTestResult = (error as Error).message;
    } finally {
      this.syncTesting = false;
    }
  }

  private applySettingValues(values: MoniSettingValues): void {
    this.settingValues = values;
    this.themeName = values.themeName;
    this.dotsVisible = values.dotsVisible;
    this.palette = values.themeName === 'cute' ? MoniPalette.cute() : MoniPalette.immersive();
    if (values.lowPowerMode) {
      this.palette.useGlass = false;
      this.palette.shadowRadius = 0;
      this.palette.shadowOffsetY = 0;
    }
    this.settings?.saveValues(values);
  }

  private setActive(note: MoniNote): void {
    this.activeNote = note.copy();
    this.hasActiveNote = true;
    this.draft = note.content;
    this.savedLabel = '已保存到本地';
    this.settings?.saveLastNote(note.relativePath);
  }

  private async openNote(note: MoniNote): Promise<void> {
    await this.saveDraft();
    this.notes = await moniVault.listNotes();
    const freshNote: MoniNote | undefined = this.notes.find((candidate: MoniNote): boolean =>
      candidate.relativePath === note.relativePath);
    this.setActive(freshNote ?? note);
    this.libraryOpen = false;
  }

  private editDraft(text: string): void {
    this.draft = text;
    this.activeNote.content = text;
    this.savedLabel = '正在编辑';
    if (this.saveTimer >= 0) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = -1;
      this.saveDraft();
    }, 650);
    moniSync.notifyLocalEdit();
  }

  private saveDraft(): Promise<void> {
    if (this.saveTimer >= 0) {
      clearTimeout(this.saveTimer);
      this.saveTimer = -1;
    }
    if (!this.hasActiveNote) {
      return this.saveChain;
    }
    const snapshot: MoniNote = this.activeNote.copy();
    snapshot.content = this.draft;
    this.savedLabel = '正在保存';
    this.saveChain = this.saveChain.then(async (): Promise<void> => {
      await moniVault.save(snapshot, snapshot.content);
      if (this.activeNote.relativePath === snapshot.relativePath && this.draft === snapshot.content) {
        this.savedLabel = '已保存到本地';
      }
    });
    return this.saveChain;
  }

  private async createNote(): Promise<void> {
    await this.saveDraft();
    const note: MoniNote = await moniVault.createNote(this.settingValues.newNoteLocation, this.activeNote.relativePath);
    this.notes = await moniVault.listNotes();
    this.setActive(note);
    this.libraryOpen = false;
    moniSync.requestSync();
  }

  private async importNote(): Promise<void> {
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    const documents: picker.DocumentViewPicker = new picker.DocumentViewPicker(context);
    let uris: string[];
    try {
      uris = await documents.select({ maxSelectNumber: 1 });
    } catch (error) {
      const failure: BusinessError = error as BusinessError;
      if (failure.code === 13900042) {
        return;
      }
      throw new Error(failure.message);
    }
    const uri: string | undefined = uris[0];
    if (uri === undefined) {
      return;
    }
    const name: string = new fileUri.FileUri(uri).name;
    if (!name.toLowerCase().endsWith('.md')) {
      throw new Error('请选择 Markdown 文件');
    }
    await this.saveDraft();
    const note: MoniNote = await moniVault.importNote(uri, name.substring(0, name.length - 3));
    this.notes = await moniVault.listNotes();
    this.setActive(note);
    this.libraryOpen = false;
    moniSync.requestSync();
  }

  private async exportNote(): Promise<void> {
    if (!this.hasActiveNote) {
      return;
    }
    await this.saveDraft();
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    const documents: picker.DocumentViewPicker = new picker.DocumentViewPicker(context);
    let uris: string[];
    try {
      uris = await documents.save({ newFileNames: [`${this.activeNote.title}.md`] });
    } catch (error) {
      const failure: BusinessError = error as BusinessError;
      if (failure.code === 13900042) {
        return;
      }
      throw new Error(failure.message);
    }
    const uri: string | undefined = uris[0];
    if (uri !== undefined) {
      const exported: MoniNote = this.activeNote.copy();
      exported.content = this.draft;
      await moniVault.exportNote(exported, uri);
      this.toast('Markdown 已导出');
    }
  }

  private async openInfo(): Promise<void> {
    if (!this.hasActiveNote) {
      return;
    }
    this.infoOpen = true;
    this.analysisLoading = true;
    this.analysisError = '';
    this.analysis = new MoniAnalysis([], []);
    this.backlinks = [];
    try {
      await this.saveDraft();
      const notes: MoniNote[] = await moniVault.listNotes();
      this.notes = notes;
      this.analysis = await analyzeMoniMarkdown(this.draft);
      this.backlinks = await moniBacklinks(this.activeNote, notes);
    } catch (error) {
      this.analysisError = (error as Error).message;
    } finally {
      this.analysisLoading = false;
    }
  }

  private revealHeading(position: number): void {
    this.infoOpen = false;
    this.revealPosition = position;
  }

  // 同名笔记打开目录中排在最前的一篇
  private async openWikiLink(target: string): Promise<void> {
    const note: MoniNote | undefined = this.notes.find((candidate: MoniNote): boolean => candidate.title === target);
    if (note === undefined) {
      this.getUIContext().getPromptAction().showToast({ message: `笔记“${target}”尚未创建` });
      return;
    }
    this.infoOpen = false;
    await this.openNote(note);
  }

  private async openNotePath(path: string): Promise<void> {
    this.notes = await moniVault.listNotes();
    const note: MoniNote | undefined = this.notes.find((candidate: MoniNote): boolean => candidate.relativePath === path);
    if (note === undefined) {
      this.toast(`笔记“${path}”已经不存在`);
      return;
    }
    this.settingsOpen = false;
    this.infoOpen = false;
    await this.openNote(note);
  }

  private toast(message: string): void {
    this.getUIContext().getPromptAction().showToast({ message: message });
  }

  // 界面操作失败时把原因显示出来
  private runSafely(operation: () => Promise<void>): void {
    operation().catch((error: Error): void => {
      this.toast(error.message);
    });
  }

  private openExternalLink(target: string): void {
    if (!target.startsWith('https://') && !target.startsWith('http://')) {
      this.toast('只能打开网页链接');
      return;
    }
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    context.openLink(target, { appLinkingOnly: false }).catch((error: Error): void => {
      this.toast(`无法打开链接：${error.message}`);
    });
  }

  private deleteCurrentNote(): void {
    if (!this.hasActiveNote) {
      return;
    }
    this.settingsOpen = false;
    if (!this.settingValues.confirmDelete) {
      this.runSafely(() => this.confirmDeleteNote());
      return;
    }
    this.getUIContext().showAlertDialog({
      title: '删除笔记',
      message: `确定删除“${this.activeNote.title}”吗？此操作无法撤销。`,
      primaryButton: { value: '取消', action: () => {} },
      secondaryButton: { value: '删除', action: () => this.runSafely(() => this.confirmDeleteNote()) }
    });
  }

  private async confirmDeleteNote(): Promise<void> {
    await this.saveDraft();
    // 笔记可能已经被同步删除，这时直接更新界面
    if (moniVault.exists(this.activeNote.relativePath)) {
      await moniVault.delete(this.activeNote);
    }
    this.notes = await moniVault.listNotes();
    this.hasActiveNote = false;
    this.draft = '';
    if (this.notes.length > 0) {
      this.setActive(this.notes[0]);
    } else {
      this.activeNote = new MoniNote('', '', '', 0, 0);
      this.settings?.saveLastNote('');
    }
    moniSync.requestSync();
  }

  private immersiveMaterialAvailable(): boolean {
    return deviceInfo.apiAvailable('26.0.0') && uiMaterial.isImmersiveMaterialSupported();
  }

  private titleMaterial(): uiMaterial.Material | undefined {
    if (this.palette.useGlass && this.immersiveMaterialAvailable()) {
      return new uiMaterial.ImmersiveMaterial({ style: uiMaterial.ImmersiveStyle.REGULAR });
    }
    return undefined;
  }

  private navigationMenus(): NavigationMenuItem[] {
    const items: NavigationMenuItem[] = [];
    if (!this.wideLayout) {
      items.push({
        value: '目录',
        icon: $r('sys.symbol.list_bullet'),
        action: () => {
          this.libraryOpen = true;
        }
      });
    }
    if (this.settingValues.showRightPanel) {
      items.push({
        value: '笔记信息',
        icon: $r('sys.symbol.info_circle'),
        action: () => this.openInfo()
      });
    }
    return items;
  }

  @Builder
  LegacyHeader() {
    Row({ space: 9 }) {
      Image($r('app.media.startIcon')).width(34).height(34).borderRadius(11)
      Text('Moni Notes').fontSize(19).fontWeight(FontWeight.Bold).fontColor(this.palette.text)
      Text(this.syncTagLabel()).fontSize(11).fontColor(this.palette.accentText)
        .padding({ left: 8, right: 8, top: 4, bottom: 4 }).borderRadius(999).backgroundColor(this.palette.accent)
      Blank()
      if (!this.wideLayout) {
        MoniIconButton({ palette: this.palette, icon: $r('sys.symbol.list_bullet'), label: '笔记目录', compact: true,
          onTap: () => {
            this.libraryOpen = true;
          } })
      }
      if (this.settingValues.showRightPanel) {
        MoniIconButton({ palette: this.palette, icon: $r('sys.symbol.info_circle'), label: '笔记信息', compact: true,
          onTap: () => this.openInfo() })
      }
    }
    .width('100%').height(88).padding({ left: 10, right: 6 }).margin({ bottom: 8 })
    .borderRadius(this.palette.controlRadius).backgroundColor(this.palette.panel)
    .backgroundBlurStyle(this.palette.useGlass ? BlurStyle.COMPONENT_THICK : BlurStyle.NONE)
  }

  @Builder
  LibraryContent() {
    MoniLibrary({
      palette: this.palette,
      notes: this.notes,
      subtitle: this.syncSubtitle(),
      settingsDetail: this.settingsDetail(),
      selectedPath: this.activeNote.relativePath,
      onOpen: (note: MoniNote) => this.openNote(note),
      onNew: () => this.createNote(),
      onImport: () => this.importNote(),
      onSettings: () => {
        this.settingsOpen = true;
      }
    })
  }

  @Builder
  EditorContent() {
    MoniEditor({
      palette: this.palette,
      note: this.hasActiveNote ? this.activeNote : undefined,
      draft: this.draft,
      savedLabel: this.savedLabel,
      editorFontSize: this.settingValues.editorFontSize,
      showPageTitle: this.settingValues.showPageTitle,
      showInfo: this.settingValues.showRightPanel,
      revealPosition: this.revealPosition,
      onEdit: (text: string) => this.editDraft(text),
      onSave: () => this.runSafely(() => this.saveDraft()),
      onInfo: () => this.openInfo(),
      onExport: () => this.exportNote(),
      onRevealHandled: () => {
        this.revealPosition = -1;
      }
    })
  }

  @Builder
  Workspace() {
    Row({ space: 12 }) {
      if (this.wideLayout) {
        Column() {
          this.LibraryContent()
        }.width(300).height('100%')
        Column() {
          this.EditorContent()
        }.layoutWeight(1).height('100%')
      } else {
        SideBarContainer(SideBarContainerType.Overlay) {
          Column() {
            this.LibraryContent()
          }.width('100%').height('100%')
          Column() {
            this.EditorContent()
          }.width('100%').height('100%')
        }
        .showSideBar(this.libraryOpen).showControlButton(false).sideBarWidth('88%')
        .minSideBarWidth(280).maxSideBarWidth(360).autoHide(false)
        .onChange((visible: boolean) => {
          this.libraryOpen = visible;
        })
        .layoutWeight(1).height('100%')
      }
    }
    .width('100%').height('100%')
  }

  @Builder
  SettingsSheet() {
    MoniSettingsPanel({
      palette: this.palette,
      settingValues: this.settingValues,
      noteCount: this.notes.length,
      syncStatus: this.syncStatus,
      syncProfile: this.syncProfile,
      syncProgress: this.syncProgress,
      syncPasswordSaved: this.syncPasswordSaved,
      syncTestResult: this.syncTestResult,
      syncTesting: this.syncTesting,
      onSyncSave: (profile: MoniSyncProfile, password: string | undefined) => this.saveSyncProfile(profile, password),
      onSyncTest: (profile: MoniSyncProfile, password: string | undefined) => this.testSyncConnection(profile, password),
      onSync: () => moniSync.requestSync(),
      onSyncForce: () => moniSync.requestSync(true),
      onOpenPath: (relativePath: string) => this.openNotePath(relativePath),
      onChange: (values: MoniSettingValues) => this.applySettingValues(values),
      onImport: () => {
        this.settingsOpen = false;
        this.runSafely(() => this.importNote());
      },
      onExport: () => {
        this.settingsOpen = false;
        this.runSafely(() => this.exportNote());
      },
      onDelete: () => this.deleteCurrentNote()
    })
  }

  @Builder
  InfoSheet() {
    MoniInfoPanel({
      palette: this.palette,
      activeNote: this.activeNote,
      analysis: this.analysis,
      notes: this.notes,
      backlinks: this.backlinks,
      loading: this.analysisLoading,
      failure: this.analysisError,
      characterCount: this.draft.length,
      onReveal: (position: number) => this.revealHeading(position),
      onWikiLink: (target: string) => this.openWikiLink(target),
      onExternalLink: (target: string) => this.openExternalLink(target),
      onOpenPath: (path: string) => this.openNotePath(path)
    })
  }

  build() {
    Stack() {
      MoniBackdrop({ palette: this.palette, showDots: this.dotsVisible && !this.settingValues.lowPowerMode,
        cuteTheme: this.themeName === 'cute' })
      Navigation(this.pathStack) {
        if (this.loading) {
          Column({ space: 14 }) {
            LoadingProgress().width(40).height(40).color(this.palette.accent)
            Text('正在打开笔记苗圃').fontSize(14).fontColor(this.palette.muted)
          }.width('100%').height('100%').justifyContent(FlexAlign.Center)
        } else {
          Column() {
            if (!this.immersiveMaterialAvailable()) {
              this.LegacyHeader()
            }
            Column() {
              this.Workspace()
            }.width('100%').layoutWeight(1)
          }
          .width('100%').height('100%').padding(this.wideLayout ? 14 : 8)
        }
      }
      .titleMode(NavigationTitleMode.Mini)
      .title('Moni Notes', {
        barStyle: BarStyle.SAFE_AREA_PADDING,
        backgroundColor: this.palette.useGlass ? Color.Transparent : this.palette.canvasSecondary,
        backgroundBlurStyle: this.palette.useGlass ? BlurStyle.COMPONENT_THICK : BlurStyle.NONE,
        systemMaterial: this.titleMaterial()
      })
      .hideBackButton(true)
      .hideTitleBar(!this.immersiveMaterialAvailable())
      .hideToolBar(true)
      .menus(this.navigationMenus())
      .mode(NavigationMode.Stack)
      .backgroundColor(Color.Transparent)
      .bindSheet($$this.infoOpen, this.InfoSheet(), {
        height: SheetSize.MEDIUM,
        detents: [SheetSize.MEDIUM, SheetSize.LARGE],
        dragBar: true,
        showClose: true,
        title: { title: '笔记信息' },
        backgroundColor: this.palette.panelStrong
      })
    }
    .width('100%').height('100%')
    .bindSheet($$this.settingsOpen, this.SettingsSheet(), {
      height: SheetSize.LARGE,
      detents: [SheetSize.MEDIUM, SheetSize.LARGE],
      dragBar: true,
      showClose: true,
      title: { title: '设置' },
      backgroundColor: this.palette.panelStrong
    })
    .onAreaChange((_: Area, area: Area) => {
      const nextWide: boolean = Number(area.width) >= 600;
      if (nextWide !== this.wideLayout) {
        this.wideLayout = nextWide;
        this.libraryOpen = false;
      }
    })
  }
}

let backgroundSaver: (() => Promise<void>) | undefined = undefined;

export function registerHarmonyBackgroundSaver(handler: () => Promise<void>): void {
  backgroundSaver = handler;
}

export async function saveHarmonyDraftOnBackground(): Promise<void> {
  if (backgroundSaver !== undefined) {
    return backgroundSaver();
  }
}

let foregroundHandler: (() => void) | undefined = undefined;

export function registerHarmonyForegroundHandler(handler: () => void): void {
  foregroundHandler = handler;
}

export function notifyHarmonyForeground(): void {
  if (foregroundHandler !== undefined) {
    foregroundHandler();
  }
}
