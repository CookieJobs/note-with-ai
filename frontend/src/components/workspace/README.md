# 工作区公共层

[WorkspaceRoot](WorkspaceRoot.tsx) 只为 `/notes`、`/chat`、`/inspiration`、`/profile` 挂载持久外壳，认证与全部后台路由不进入它。[WorkspaceShell](WorkspaceShell.tsx) 拥有侧栏、账户菜单、灵感未读数、设置、共享账户 dialog 和唯一未保存确认弹窗。全局规则见 [DESIGN.md](../../../../DESIGN.md)、[现行架构](../../../../ARCHITECTURE_DOCUMENTATION.md)。

## 页面接口与导航

[WorkspaceContext](WorkspaceContext.tsx) 是模块接口：页面登记最新编辑状态、保存动作、最近笔记和真实聊天操作，外壳不拥有第二套业务草稿。登记清理核对身份，旧 effect 不能清除后来登记。笔记与灵感通过顶栏挂载点渲染当前视图所需的导航、操作或搜索。顶栏独立于正文滚动，页面离开时自动卸载自己的操作。宽屏展开侧栏时，没有操作的顶栏不占空间。笔记详情和发现阅读通过 WorkspaceBackButton 在顶栏左侧同一位置显示返回，其他操作留在右侧。

[useWorkspaceNavigation](useWorkspaceNavigation.ts) 统一程序导航、`beforeunload` 和浏览器前进后退保护。未保存时允许保存并继续、放弃或继续编辑；保存失败/冲突或保存期间后来输入不得静默跳转。[WorkspacePopstateBridge](WorkspacePopstateBridge.tsx) 在路由边界持续挂载，工作区活动订阅先于 Next 历史恢复处理；退出工作区移除订阅和 history 包装，认证与后台不修改历史行为。

主导航点击通过离开保护后立即更新选中项、侧栏和页内加载提示。路由提交由 React transition 跟踪，等待期间隐藏原正文和顶栏操作，保留页面挂载。笔记页在浏览器空闲时预取对话和灵感路由，开启省流量时跳过。业务数据仍由目标页面管理。短于 100ms 的切换不显示过渡文案。异步到达的内容仅淡入，遵循减少动态效果设置。对话历史有本地数据时先显示，无数据时等待服务器确认再显示空状态。

笔记编辑浮层开启时，页面在浮层内提供返回入口，外壳暂停侧栏交互。设置覆盖当前任务，不卸载页面。只有最上层弹层处理 Escape、遮罩和焦点循环，关闭恢复触发焦点。退出登录、改密入口同样经过未保存保护；资料表单保留当前任务上下文，打开中的账户编辑不被另一入口替换。表单和改密成功后的会话清理由[个人页模块](../../app/profile/README.md)说明。

## 共享状态与主题

笔记 tab 的侧栏场景区使用完整记录月历替换最近笔记，按需加载 NotesCalendar，保持翻月、真实统计和局部重试。主内容不再包含第二份月历；页面创建 / 删除成功后通过可选 refreshNotesCalendar 通知外壳更新。阅读和编辑仍属于笔记 tab，月历保持挂载与选中月份；侧栏折叠隐藏、窄窗抽屉按既有规则显示。AI 对话侧栏显示对话历史，个人页侧栏显示最近笔记，灵感侧栏仅保留工作区导航和账户菜单。

[useWorkspaceRecentNotes](useWorkspaceRecentNotes.ts) 仅维护最近五条链接投影。冷进入个人页且没有当前账户可信投影时，从现有 `/api/notes` 读取首屏；不加载 `useNotes`/Tiptap、不填充 React Query 笔记缓存。笔记页成功登记（含确认空库）优先于迟到读取，未加载/失败不冒充空库；成功投影同账户跨路由复用、不轮询，失败可重试。账户、路由或卸载废弃旧请求。

笔记和灵感页的主导航上方省去新建笔记入口，笔记页从主内容区新建。AI 对话页在主导航下方的对话历史区顶部提供「新建对话」，桌面折叠时保留加号按钮。聊天侧栏使用页面登记的历史、选择和删除操作，并在列表标题旁提供批量管理图标。长历史列表保留内部滚动，桌面折叠与窄窗抽屉分别处理。定期灵感设置由外壳唯一 controller 拥有，页面与设置共用服务端确认值，详见[灵感模块](../../app/inspiration/README.md)。

[useWorkspacePreferences](useWorkspacePreferences.ts) 校验并恢复本机主题、字号、动效和侧栏偏好。[Workspace.module.scss](Workspace.module.scss) 将 tokens 和旧变量桥接限制在根容器及工作区弹层，不给 html/body 设置全局深色。实色按钮使用 `button.类名` 抵抗 Tailwind reset，默认、悬停、禁用和深浅主题均需浏览器检查。

焦点外框使用零优先级的 `:where(.root :focus-visible)` 作为兜底，让输入框、搜索容器、富文本编辑器各自的焦点样式优先生效，避免点击输入时叠加内部蓝框；笔记页复用外壳规则。按钮和链接仍保留键盘焦点提示。修改后须在浏览器检查鼠标点击与 Tab 导航，包含深浅主题。

回归入口：[外壳与账户隔离](Workspace.test.tsx)、[导航保护](useWorkspaceNavigation.test.tsx)、[最近笔记登记](../../app/notes/page.recent-registration.test.tsx)。原生焦点、长历史滚动和断点布局的验收范围属于发布记录，不能用状态测试代替。

侧栏品牌使用 [BrandIcon](../brand/BrandIcon.tsx) 的蓝色折页图形，继续与 NoteWithAI 文字独立排版；保留 29px 图形容器、原间距与折叠交互，不再叠加旧蓝色底板。

宽屏点击侧栏开关后，侧栏宽度与主内容区同步过渡。展开时月历按最终宽度排版，随侧栏逐步显露，短窗口内仍可纵向滚动。窄屏抽屉从左侧滑入滑出，遮罩同步淡入淡出，关闭时立即退出键盘导航。两种动效均为 220ms，并遵循工作区和系统的减少动效设置。

2026-11-15 Design System V2：工作区 SCSS 持有浅蓝/中性色、表面/阴影/圆角 tokens，Lucide 描边统一 1.75。侧栏 274px、导航 44px、新建入口细边框，深色保留独立表面；折叠及抽屉行为沿用。详见根目录 DESIGN.md。

工作区账户设置中的主动提问偏好由服务端提供。仅纳入主动提问的账号可见开关及已隐藏主题，可撤销反馈。保存后聊天空态重新读取已准备的题目。
