# DSH 任务进度邮件 · 0.1.3

`progress_mail` 只在任务显式调用时处理一条事件。默认关闭发送，不读取会话、任务文件、URL 或邮箱，不启动定时任务或网络监听。它只支持向部署者确认的一个本人地址发送纯文本。没有抄送、附件、富文本或自动重试。

## 安装与升级

使用 Node.js 24、DSH 0.2.2-rc.1 和独立测试配置。安装依赖需要 npm 仓库或已有缓存。若从源码开始，先在源码目录执行以下命令。

```powershell
npm install --ignore-scripts
npm test
npm pack --ignore-scripts
```

从安装包所在目录运行下列命令。先核对发布者提供的校验值和文件清单。

```powershell
Get-FileHash ./dsh-progress-mail-0.1.3.tgz -Algorithm SHA256
tar -tf ./dsh-progress-mail-0.1.3.tgz
dsh plugin --profile mail-demo add ./dsh-progress-mail-0.1.3.tgz
dsh --profile mail-demo --dump-config | Select-String 'dsh-progress-mail'
dsh --profile mail-demo --dump-config-schema | Select-String 'ownerAddress'
```

基础 profile 适合验证加载。交互使用需要已有模型和交互入口的独立可信 profile。宿主提供 Cordis 和 dsh-tools，pnpm 可能报告 peer 缺失。以真实宿主的加载和工具调用结果为准。只在没有实际隐私配置的测试 profile 导出配置。

升级前先禁用发送，备份配置与私有记录目录，移除旧的宽泛规则。新版省略模式只检查，每条规则必须逐事件重新审阅。保留原账本，缺少内容指纹的旧记录会拒绝重发。卸载时先移除自行添加的覆盖行，再执行 `dsh plugin --profile mail-demo remove dsh-progress-mail`。回滚时保持禁发，安装此前审阅的包并核对兼容性。

## 从 0.1.2 迁移

先把 enabled 设为 false，再移除旧字段 allowApproval。遗留的 true 会阻止发送，false 仅为兼容保留。新版 authorizationMode 默认是 disabled，不会根据已有规则推断授权方式。选择 rules 时逐条审阅 sendRules，选择 approval 时必须清空 sendRules。其他模式下配置非空规则会拒绝发送。规则未匹配时直接拒绝，不触发人工审批。拒绝或无法取得人工审批时也不会转用规则。保留原账本目录，重新加载并核实预览和授权方式后再启用。

重复回执只允许带毫秒的标准 UTC 时间戳（YYYY-MM-DDTHH:mm:ss.sssZ）。时间格式或日历值异常时省略该字段，仍保留事件占位。格式检查无法证明账本内容真实，请限制目录写权限。

## 最小化输入

默认只需要三个字段。jobId 和 eventId 是稳定的非敏感短代号，用于本地去重，不写进邮件。不要使用会话编号、密钥或真实身份。status 可选 in_progress、milestone、blocked、completed 或 failed。以下示例仅检查。

```json
{"jobId":"demo","eventId":"stage-95","status":"milestone","progressPercent":95}
```

- 省略 mode 或使用 check 只校验输入，不返回主题和正文。check 不验证账号或网络。
- 显式 preview 或 draft 显示主题、正文与保存风险提示。已配置发件人和收件人时，还会返回 binding。草稿不写入邮箱。
- 只有 send 会请求投递。收件人、SMTP 设置、审批和规则均不能由工具参数指定。
- 可按需提供公开别名 taskName（最长 64 个字符）、整数进度 progressPercent（0 至 100）和固定 UTC 时间 reportedAt（例如 2026-01-01T12:00:00Z）。默认不添加当前时间。自由文本 keyResult、blocker、nextStep、message 各限单行 160 字符，必须同时列入 share 数组。只提供获准外发的摘要，不要复制日志、对话或工作路径。

```json
{"mode":"preview","jobId":"demo","eventId":"pause","status":"blocked","share":["blocker"],"blocker":"等待复核"}
```

## 固定收件人与授权

将 [覆盖示例](examples/cordis.patch.example.yml) 中的一行合并到独立 profile 的 cordis.patch.yml。已有 progress-mail 行时更新它，避免重复插入。覆盖会替换整段 config。其他示例是 config 片段，所有地址和主机均为虚构值。

1. 先保持 enabled 为 false。设置 ownerAddress 为自己的唯一收件地址，核实后才设置 ownerConfirmed 为 true。配置 fromAddress、smtpUsername（完整登录邮箱）、smtpHost、smtpPort 和 smtpSecurity。implicit 通常用 465，starttls 通常用 587，强制升级且校验证书与主机名。按运营方公布的参数配置，包括支持标准 SMTP 的 Coremail 部署。
2. passwordEnv 只填写专用环境变量名。由可信启动器注入客户端专用密码。passwordPolicy 默认 preserve，只有运营方明确说明空格只是显示分组时才选择 strip-ascii-spaces。ledgerDir 必须是工作区外的本机私有绝对目录，限制其他进程访问。timeoutMs 和全局 minIntervalMs 默认均为 60000。
3. 规则方式将 authorizationMode 设为 rules。先预览并核对地址、标题和全文，将返回的 64 位十六进制 binding 连同精确 jobId、eventId、status 写入可信配置的一条 sendRules 规则，确认后把 consent 设为 true。规则模板故意禁用。不要让模型自行修改配置。binding 是内容指纹，不是授权凭据。只有配置内显式同意的规则才有效。
4. 逐次审批时将 authorizationMode 设为 approval，保持 sendRules 为空。宿主审批请求包含完整收件人、发件人、Message-ID、标题和正文。只有本次 allowed-once 生效。遇到折叠、截断或无法核对的界面，请拒绝并停用交互审批。宿主无可用审批服务时拒绝发送。
5. 仅在完成审阅后将 enabled 设为 true，重新加载配置。用相同内容显式调用 send。插件用同一份不可变邮件生成审批和提交请求。标识、状态、最终内容、收发地址、账号或 SMTP 路由变化会产生新指纹和 Message-ID，旧规则失效。相同事件一旦占位，即使重新授权也不能再次提交。

## 隐私与结果

常见口令、令牌、Cookie、地址、路径、多行日志和部分控制字符会被阻挡。规则可能误报或漏报，不能可靠识别姓名、编码后的秘密或所有隐私。不要把敏感内容放进参数。DSH 可能在调用前记录输入，并保存预览、审批全文、地址、配置和工具结果。同一宿主中的其他插件或子进程可能接触环境变量。请隔离运行，审查日志保留策略，保护配置和目录。插件无法清除宿主记录。若不能接受审批记录留存，请关闭交互审批，使用受信配置并限制预览。

发送回执只给状态、原因、重复标记和可能的接受时间。账本只保存散列、时间和状态码。散列可被关联，不能当作匿名化。accepted 只表示 SMTP 接受，rejected 表示明确拒收，not_attempted 表示未提交，unknown 表示结果不确定。断连、超时或进程崩溃后请人工核对，不自动重试，也不要更换编号绕过去重。限频不排队，多个独立账本不共享去重状态。

测试使用虚构数据和内存 SMTP，覆盖 DATA 后断连、550 拒绝、250 接受、跨进程重放及并发。没有验证真实 TLS 握手、实际投递和所有宿主审批界面。

## 许可与第三方依赖

本插件采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](LICENSE)，属于**源码可见（source-available）**软件。第 2 条限制了对特定主体的授权，因此它不属于 OSI 批准的开源许可。请阅读[官方许可文本](https://github.com/the-shop/mitnc/blob/main/LICENSE)。再分发时请按许可要求保留版权声明、授权声明及第 2 条。

第三方软件沿用各自的许可。运行依赖包括 Nodemailer（MIT-0）和 @deepseek-ai/schemastery（MIT）。宿主提供 @deepseek-ai/cordis 和 @deepseek-ai/dsh-tools（MIT），测试另用 @deepseek-ai/dsh-system-prompt（MIT）。这些依赖单独安装，原有许可和声明继续有效。
