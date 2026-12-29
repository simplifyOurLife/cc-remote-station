import { copyText } from "./copy";
import { LineIcon } from "./LineIcon";
import { useMinimal } from "./theme";

/** 常见连接错误的一句「怎么办」；认不出来就不显示 */
const HINTS: [RegExp, (port: number) => string][] = [
  [/10061|refused|积极拒绝/i, (p) => `这个地址的 ${p} 端口没有 SSH 服务在监听。确认 sshd 已启动、主机地址和端口填对了。`],
  [/10060|timed? ?out|超时|没有正确答复/i, (p) => `连接超时。检查网络或 VPN，以及防火墙 / 安全组是否放行了 ${p} 端口。`],
  [/11001|11004|resolve|lookup|no such host|不知道这样的主机/i, () => "找不到这个主机名。检查拼写，或改用 IP 地址。"],
  [/10051|10065|unreachable|无法访问的网络|不可达/i, () => "网络不可达。检查本机网络、VPN 或跳板机设置。"],
  [/host ?key|指纹/i, () => "服务器指纹和上次不一致。如果是重装了系统或换了机器，在本机 known_hosts 里删掉这台主机的旧记录。"],
  [/auth|permission denied|认证|密码|口令|publickey/i, () => "认证失败。检查用户名、私钥或密码。"],
];

export function linkHint(message: string, port: number): string | null {
  const hit = HINTS.find(([re]) => re.test(message));
  return hit ? hit[1](port) : null;
}

export interface LinkFailure {
  message: string;
  /** 第几次失败 */
  fails: number;
  /** 毫秒时间戳 */
  at: number;
}

/**
 * 对话和终端共用的「连接失败」卡片：标签 → 标题 → 原始错误 → 怎么办 → 次数/时间/目标 → 按钮。
 * fail 红色（连不上）；exited 琥珀（远端退出）；retry 琥珀（正在重连，按钮置灰）
 */
export function LinkAlert({
  kind,
  hostName,
  target,
  port,
  failure,
  exitCode,
  note,
  title,
  onRetry,
  onEditHost,
}: {
  kind: "fail" | "exited" | "retry";
  hostName: string;
  /** user@host:port */
  target: string;
  port: number;
  failure?: LinkFailure | null;
  exitCode?: number | null;
  /** 信息行末尾的补充说明 */
  note?: string;
  /** 不是 SSH 连不上的失败（远程桌面）换个标题，也不给 SSH 的排查提示 */
  title?: string;
  onRetry: () => void;
  onEditHost?: () => void;
}) {
  const minimal = useMinimal();
  const time = (ms: number) => new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
  if (kind === "retry")
    return (
      <div className="link-alert retry" role="status">
        <span className="link-alert-tag">
          <span className="spinner" /> 正在重连
        </span>
        <h3>
          {minimal && <span className="spinner" />}正在连接 {hostName}
        </h3>
        <pre className="link-alert-msg">{target}</pre>
      </div>
    );
  if (kind === "exited")
    return (
      <div className="link-alert exited" role="alert">
        <span className="link-alert-tag">■ 已退出</span>
        <h3>
          {minimal && <LineIcon name="info" size={18} />}会话已结束
        </h3>
        <pre className="link-alert-msg">远端程序已退出（退出码 {exitCode ?? "未知"}）</pre>
        <p className="link-alert-meta">{target}</p>
        <div className="link-alert-actions">
          <button className="primary" autoFocus onClick={onRetry}>
            重新连接
          </button>
        </div>
      </div>
    );
  const message = failure?.message ?? "";
  const hint = title ? null : linkHint(message, port);
  return (
    <div className="link-alert fail" role="alert">
      <span className="link-alert-tag">✕ 连接失败</span>
      <h3>
        {minimal && <LineIcon name="warn" size={18} />}
        {title ?? `连不上 ${hostName}`}
      </h3>
      <pre className="link-alert-msg">{message}</pre>
      {hint && <p className="link-alert-hint">{hint}</p>}
      <p className="link-alert-meta">
        {failure && failure.fails > 0 && (
          <>
            第 {failure.fails} 次失败<i>│</i>
            {time(failure.at)}
            <i>│</i>
          </>
        )}
        {target}
        {note && (
          <>
            <i>│</i>
            {note}
          </>
        )}
      </p>
      <div className="link-alert-actions">
        <button onClick={() => copyText(message, "错误")}>复制错误</button>
        {onEditHost && <button onClick={onEditHost}>编辑主机</button>}
        <button className="primary" autoFocus onClick={onRetry}>
          重新连接
        </button>
      </div>
    </div>
  );
}
