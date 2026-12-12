import { MoniPalette } from '../model/MoniModels';
import { MoniSyncConflict, MoniSyncFailure, MoniSyncProfile, MoniSyncProgress, MoniSyncStatus } from '../model/MoniSyncModels';
import { MoniToggleRow } from './MoniControls';

const STATE_LABELS: Map<string, string> = new Map<string, string>([
  ['unconfigured', '未配置同步'],
  ['idle', '等待首次同步'],
  ['syncing', '正在同步'],
  ['synced', '已同步'],
  ['failed', '同步失败']
]);
const ERROR_COLOR: string = '#d9534f';

export function moniFormatTime(value: string): string {
  const date: Date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const pad: (part: number) => string = (part: number): string => part < 10 ? `0${part}` : `${part}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

@Component
export struct MoniSyncPanel {
  @Prop palette: MoniPalette;
  @Prop status: MoniSyncStatus;
  @Prop profile: MoniSyncProfile;
  @Prop progress: MoniSyncProgress;
  @Prop passwordSaved: boolean;
  @Prop testResult: string;
  @Prop testing: boolean;
  onSave: (profile: MoniSyncProfile, password: string | undefined) => void = () => {};
  onTest: (profile: MoniSyncProfile, password: string | undefined) => void = () => {};
  onSync: () => void = () => {};
  onForce: () => void = () => {};
  onOpenPath: (relativePath: string) => void = () => {};
  @State serverUrl: string = '';
  @State remoteDirectory: string = '';
  @State username: string = '';
  @State password: string = '';
  @State allowCleartext: boolean = false;

  aboutToAppear(): void {
    this.serverUrl = this.profile.serverUrl;
    this.remoteDirectory = this.profile.remoteDirectory;
    this.username = this.profile.username;
    this.allowCleartext = this.profile.allowCleartext;
  }

  private enteredProfile(): MoniSyncProfile {
    return new MoniSyncProfile(this.serverUrl, this.remoteDirectory, this.username, this.allowCleartext);
  }

  // 密码栏留空时沿用已保存的密码
  private enteredPassword(): string | undefined {
    return this.password.length === 0 && this.passwordSaved ? undefined : this.password;
  }

  private forcingLabel(): string {
    const failure: MoniSyncFailure | undefined = this.status.failure;
    if (failure === undefined) {
      return '';
    }
    if (failure.code === 'webdav-mass-delete-local') {
      return '仍然删除本地副本';
    }
    if (failure.code === 'webdav-mass-delete-remote') {
      return '仍然删除远程文件';
    }
    return '';
  }

  private progressText(): string {
    const counter: string = this.progress.total > 0 ? ` ${this.progress.completed}/${this.progress.total}` : '';
    const current: string = this.progress.currentPath.length > 0 ? ` · ${this.progress.currentPath}` : '';
    return `${this.progress.stage}${counter}${current}`;
  }

  @Builder
  StatusCard() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Circle().width(9).height(9).fill(this.status.state === 'failed' ? ERROR_COLOR : this.palette.accent)
        Text(STATE_LABELS.get(this.status.state) ?? this.status.state)
          .fontSize(16).fontWeight(FontWeight.Bold).fontColor(this.palette.text)
      }
      if (this.status.state === 'syncing') {
        Text(this.progressText()).fontSize(13).fontColor(this.palette.textSecondary).width('100%')
      }
      if (this.status.lastSyncedAt.length > 0) {
        Text(`最近同步  ${moniFormatTime(this.status.lastSyncedAt)}`)
          .fontSize(13).fontColor(this.palette.textSecondary).width('100%')
      }
      if (this.status.summary.length > 0) {
        Text(`上次结果  ${this.status.summary}`).fontSize(13).fontColor(this.palette.textSecondary).width('100%')
      }
      if (this.status.failure !== undefined) {
        Text(this.status.failure.reason.length > 0 ? this.status.failure.reason : '同步失败，没有返回更多信息')
          .fontSize(13).fontColor(ERROR_COLOR).width('100%')
        Text(`错误代码  ${this.status.failure.code}`)
          .fontSize(12).fontColor(this.palette.muted).width('100%')
        Text(`发生时间  ${moniFormatTime(this.status.failure.occurredAt)}`)
          .fontSize(12).fontColor(this.palette.muted).width('100%')
        if (this.forcingLabel().length > 0) {
          Button(this.forcingLabel()).fontColor(this.palette.accentText).backgroundColor(this.palette.accent)
            .onClick(() => this.onForce())
        }
      }
      if (this.status.conflicts.length > 0) {
        Text(`冲突副本 ${this.status.conflicts.length} 处，两份内容都已保留`)
          .fontSize(13).fontWeight(FontWeight.Medium).fontColor(this.palette.text).width('100%')
        ForEach(this.status.conflicts, (conflict: MoniSyncConflict) => {
          Column({ space: 2 }) {
            Text(conflict.copyPath).fontSize(13).fontColor(this.palette.text)
              .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
            Text(`原文件 ${conflict.relativePath} · ${moniFormatTime(conflict.detectedAt)}`)
              .fontSize(11).fontColor(this.palette.muted).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          .alignItems(HorizontalAlign.Start)
          .width('100%')
          .onClick(() => this.onOpenPath(conflict.copyPath))
        }, (conflict: MoniSyncConflict): string => `${conflict.relativePath}-${conflict.copyPath}`)
      }
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding(16)
    .borderRadius(this.palette.controlRadius)
    .backgroundColor(this.palette.field)
  }

  @Builder
  Actions() {
    Row({ space: 8 }) {
      Button('保存设置').layoutWeight(1).fontColor(this.palette.text).backgroundColor(this.palette.field)
        .onClick(() => this.onSave(this.enteredProfile(), this.enteredPassword()))
      Button('测试连接').layoutWeight(1).fontColor(this.palette.text).backgroundColor(this.palette.field)
        .enabled(!this.testing)
        .onClick(() => this.onTest(this.enteredProfile(), this.enteredPassword()))
      Button('立即同步').layoutWeight(1).fontColor(this.palette.accentText).backgroundColor(this.palette.accent)
        .onClick(() => this.onSync())
    }
    .width('100%')
  }

  build() {
    Column({ space: 14 }) {
      this.StatusCard()
      if (this.testResult.length > 0) {
        Text(this.testResult).fontSize(13).fontColor(this.palette.textSecondary).width('100%')
      }
      Column({ space: 6 }) {
        Text('服务器地址').fontSize(15).fontColor(this.palette.text).width('100%')
        TextInput({ text: $$this.serverUrl, placeholder: 'https://dav.example.com' })
          .width('100%').fontSize(14).fontColor(this.palette.text).placeholderColor(this.palette.muted)
          .backgroundColor(this.palette.field).borderRadius(this.palette.controlRadius)
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      Column({ space: 6 }) {
        Text('远程目录').fontSize(15).fontColor(this.palette.text).width('100%')
        TextInput({ text: $$this.remoteDirectory, placeholder: 'notes' })
          .width('100%').fontSize(14).fontColor(this.palette.text).placeholderColor(this.palette.muted)
          .backgroundColor(this.palette.field).borderRadius(this.palette.controlRadius)
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      Column({ space: 6 }) {
        Text('用户名').fontSize(15).fontColor(this.palette.text).width('100%')
        TextInput({ text: $$this.username, placeholder: '不需要登录时留空' })
          .width('100%').fontSize(14).fontColor(this.palette.text).placeholderColor(this.palette.muted)
          .backgroundColor(this.palette.field).borderRadius(this.palette.controlRadius)
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      Column({ space: 6 }) {
        Text('密码').fontSize(15).fontColor(this.palette.text).width('100%')
        TextInput({ text: $$this.password, placeholder: this.passwordSaved ? '已保存，留空则保持不变' : '' })
          .width('100%').fontSize(14).type(InputType.Password).fontColor(this.palette.text)
          .placeholderColor(this.palette.muted).backgroundColor(this.palette.field)
          .borderRadius(this.palette.controlRadius)
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      MoniToggleRow({ palette: this.palette, title: '允许 HTTP 明文连接',
        description: 'HTTP 地址会以明文传输密码，只在可信网络中使用。', checked: this.allowCleartext,
        onToggle: (enabled: boolean) => {
          this.allowCleartext = enabled;
        } })
      this.Actions()
      Text('密码保存在系统安全存储，不写入仓库与同步基线。上传先把内容写入远程临时文件再移动到目标路径；本地与远程同时修改同一文件时保留冲突副本。')
        .fontSize(12).lineHeight(18).fontColor(this.palette.muted).width('100%')
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
  }
}
