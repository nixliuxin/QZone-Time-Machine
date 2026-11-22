/**
 * User-facing UI strings for the desktop app (Simplified Chinese).
 * This is the only file in the desktop app that may contain Chinese text.
 * Screen names (我的存档 / 新建 / 任务 / 查看 / 设置) and archive statuses are shared
 * with the sibling Tieba app; keep them identical.
 */
import type { ModuleKey, OutcomeKind } from '../run-state';

export const S = {
  appName: 'QQ空间时光机',
  tagline: '把你的 QQ 空间完整备份到自己的电脑上，以后不联网也能翻看。',
  privacyNote: '登录信息只保存在这台电脑上，不会上传到任何地方。',

  // Screens
  home: '我的存档',
  newJob: '新建',
  task: '任务',
  view: '查看',
  settings: '设置',
  backToHome: '返回我的存档',

  // 我的存档
  openOther: '打开其他存档…',
  openOtherFolder: '选择存档文件夹…',
  openOtherZip: '选择 .zip 存档文件…',
  openOtherZipFilter: 'QQ空间时光机存档',
  notFound: '那里没有找到存档。请选择存档文件夹（里面有 index.html），或打包好的 .zip 文件。',
  emptyTitle: '还没有存档',
  emptyBody: '点「新建」，用手机 QQ 扫码登录，就能把你的 QQ 空间备份下来。',
  status: {
    complete: '完整',
    incomplete: '未完成，可继续',
    running: '正在下载',
    missing: '找不到这个存档',
  },
  external: '其他位置',
  relocate: '重新指定位置',
  forget: '从列表移除',
  update: '更新',
  reveal: '在文件夹中显示',
  remove: '删除',
  updateBlocked: {
    zip: '已打包的存档不能更新',
    busy: '正在进行另一个任务',
    not_logged_in: '登录后才能更新',
    other_account: '需要用这个 QQ 登录才能更新',
  } as Record<string, string>,
  notViewable: '还没有生成浏览页面，继续备份完成后就能查看',
  updatedAt: (d: string) => `更新于 ${d}`,
  countLabels: {
    messages: '说说', blogs: '日志', photos: '照片', boards: '留言',
    videos: '视频', friends: '好友', shares: '分享', diaries: '日记',
  } as Record<string, string>,
  sizeUnknown: '计算大小中',
  removeTitle: '删除存档',
  removeMessage: (name: string) => `删除「${name}」的存档？`,
  removeDetail: '存档会移到回收站，需要时可以从回收站还原。',
  removeConfirm: '移到回收站',
  removeCancel: '取消',
  taskStrip: {
    running: (name: string) => `正在备份${name ? `「${name}」` : ''}`,
    open: '查看进度',
    result: '查看结果',
  },

  // 新建
  newTitle: '新建备份',
  scanLogin: '扫码登录',
  loginExpiredNote: '上次的登录已过期，请重新扫码。',
  loginBarHint: '用手机 QQ 扫描下方二维码，在手机上确认登录',
  loginCancel: '取消',
  loginErrors: {
    cancelled: '',
    timeout: '等了 5 分钟还没登录成功，请再试一次。',
    parse: '没能确认登录状态，请再扫一次码。',
    busy: '登录窗口已经打开了。',
    unknown: '登录没有成功，请再试一次。',
  } as Record<string, string>,
  account: '当前账号',
  switchAccount: '换个账号',
  saveLocation: '保存位置',
  change: '更改',
  chooseFolderTitle: '选择存档保存的位置',
  downloadMedia: '下载照片和视频（原图）',
  downloadMediaHint: '关闭后只保存文字记录，图片和视频不会存到电脑上。',
  startBackup: '开始备份',
  previousIncomplete: '这个账号上次的备份没有完成，这次会接着之前的进度继续。',
  previousComplete: '这个账号已经备份过。这次只会补上之后新发的内容，以及缺少的图片和视频。',
  ownSpaceOnly: '只备份当前登录账号自己的空间。',

  // 任务
  backingUp: '正在备份',
  stopping: '正在停止，保存进度……',
  stop: '停止',
  elapsed: '已用时',
  keepAwake: '备份可能要很久，期间请保持联网。可以随时停止，下次会接着备份。',
  waitingRateLimit: 'QQ 空间提示访问太频繁，正在放慢速度，稍等后自动重试……',
  waitingRetry: '网络有点慢，正在重试……',
  activity: {
    prepare: '正在读取账号信息',
    module: (name: string) => `正在备份${name}`,
    inline: (name: string) => (name ? `正在保存${name}里的图片和视频` : '正在检查并补齐图片和视频'),
    enrich: (name: string, what: string) => `正在补充${name}的${what}`,
    photoFiles: '正在保存相册里的照片',
    finalize: '正在整理存档',
    viewer: '正在生成浏览页面',
  },
  enrichWhat: { comments: '评论', likes: '点赞', visitors: '访客记录' } as Record<string, string>,
  modules: {
    messages: '说说',
    blogs: '日志',
    diaries: '私密日记',
    photos: '相册',
    videos: '视频',
    boards: '留言板',
    friends: '好友',
    favorites: '收藏',
    shares: '分享',
    visitors: '访客',
  } as Record<ModuleKey, string>,
  units: {
    messages: '条',
    blogs: '篇',
    diaries: '篇',
    photos: '张',
    videos: '个',
    boards: '条',
    friends: '位',
    favorites: '条',
    shares: '条',
    visitors: '条',
  } as Record<ModuleKey, string>,
  rowState: {
    pending: '等待中',
    running: '进行中',
    done: '已完成',
    unavailable: '无法获取',
    error: '没备份上',
    unfinished: '未完成',
  },
  albums: (done: number, total: number) => (total ? `${done} / ${total} 个相册` : `${done} 个相册`),
  photosCount: (n: string) => `${n} 张照片`,
  mediaRow: '图片和视频',
  photoFiles: (done: string, total: string) => `相册照片 ${done} / ${total}`,
  socialRow: '评论和点赞',
  outcome: {
    done: { title: '备份完成', body: '全部内容已经保存到你的电脑上。' },
    partial: { title: '备份完成，但有部分内容没备份上', body: '通常是网络不稳定或 QQ 空间暂时限制了访问。过一会儿在我的存档里点「更新」，只会补上没完成的部分。' },
    stopped: { title: '已停止', body: '已备份的内容都保存好了。在我的存档里点「更新」，会接着之前的进度继续。' },
    auth: { title: '登录已过期', body: '请重新扫码登录，然后在我的存档里点「更新」，会从中断的地方继续。' },
    rate_limited: { title: 'QQ 空间暂时限制了访问', body: '这是 QQ 空间的保护措施，不是你的问题。建议过几个小时再点「更新」，会接着之前的进度继续。' },
    network: { title: '网络连接出了问题', body: '请检查电脑是否联网，然后再点「更新」，会从中断的地方继续。' },
    disk: { title: '保存位置写不进去', body: '可能是磁盘空间不够，或者这个文件夹不允许写入。请清理空间或在设置里换一个保存位置，再点「更新」。' },
    not_logged_in: { title: '还没有登录', body: '请先扫码登录，再开始备份。' },
    no_access: { title: '无法访问这个空间', body: 'QQ 空间拒绝了访问。请确认登录的是你自己的账号，然后重新扫码再试。' },
    unknown: { title: '备份没有完成', body: '出现了意外问题。已经备份的内容不会丢，可以再点一次「更新」试试。' },
  } as Record<OutcomeKind, { title: string; body: string }>,
  failedModules: (names: string) => `没备份上的部分：${names}`,
  failedFiles: (n: string) => `有 ${n} 个图片或视频没下载下来。`,
  tookTime: (t: string) => `用时 ${t}`,
  rescan: '重新扫码登录',
  openLog: '查看日志',

  // 查看
  browseAll: '全部存档',
  openInBrowser: '在浏览器中打开',

  // 设置
  loginStatus: '登录状态',
  notLoggedIn: '未登录',
  loginExpired: '登录已过期',
  logout: '退出登录',
  relogin: '重新登录',
  about: '关于',
  version: (v: string) => `版本 ${v}`,
  aboutBody: '开源软件（MIT 许可）。所有数据只保存在你的电脑上。',
  repo: '项目主页',

  // Time
  duration: (h: number, m: number, s: number) =>
    h > 0 ? `${h} 小时 ${m} 分` : m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`,

  // Main-process dialogs
  quitTitle: '备份还在进行',
  quitMessage: '现在退出会停止备份。已备份的内容会保存好，下次打开在我的存档里点「更新」可以接着来。',
  quitConfirm: '停止并退出',
  quitCancel: '继续备份',
};
