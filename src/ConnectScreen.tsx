import { ReactNode, useEffect, useId, useRef, useState } from "react";
import { Host } from "./api";
import { Loading } from "./Loading";
import { Logo } from "./Logo";

type Props = {
  host: Host;
  label?: string;
  /** 主机名下面一行；默认 user@host:port */
  detail?: ReactNode;
  progress?: string;
  robot?: boolean;
};

/** 收尾动画时长，和 App.css 的 connect-out 一致 */
const LEAVE_MS = 450;

type Pt = [number, number];
type Light = { x: number; y: number; amber: boolean; blink: boolean; delay: number; dur: number };

/** 城市剪影画布 1600×240，固定种子生成，每次打开都是同一排楼 */
const CITY_W = 1600;
const CITY_H = 240;
const CITY = (() => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pts = (p: Pt[]) => p.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  /** 楼的外轮廓（左墙底 → 楼顶轮廓 → 右墙底） */
  const body = (x: number, w: number, roof: Pt[]) => pts([[x, CITY_H], ...roof, [x + w, CITY_H]]);

  // 远景：间隔排开的高楼，部分带尖塔或阶梯顶
  const far: string[] = [];
  for (let x = 0; x < CITY_W; ) {
    const w = 36 + rnd() * 54;
    const top = CITY_H - (90 + rnd() * 135);
    const r = rnd();
    let roof: Pt[];
    if (r < 0.3) {
      const s = 20 + rnd() * 25;
      roof = [[x, top], [x + w / 2 - 3, top], [x + w / 2, top - s], [x + w / 2 + 3, top], [x + w, top]];
    } else if (r < 0.55) {
      const a = w * 0.22;
      roof = [[x, top + 18], [x + a, top + 18], [x + a, top], [x + w - a, top], [x + w - a, top + 18], [x + w, top + 18]];
    } else {
      roof = [[x, top], [x + w, top]];
    }
    far.push(body(x, w, roof));
    x += w + rnd() * 20;
  }

  // 近景：首尾相接的楼群，平顶 / 阶梯顶 / 斜顶；整条楼顶轮廓连成一条线用来勾边
  const near: string[] = [];
  const edge: Pt[] = [];
  const lights: Light[] = [];
  const beacons: { x: number; y: number; delay: number }[] = [];
  const antennas: string[] = [];
  for (let x = 0; x < CITY_W; ) {
    const w = 24 + rnd() * 56;
    const h = rnd() < 0.1 ? 150 + rnd() * 25 : 30 + rnd() * 110;
    const top = CITY_H - h;
    const r = rnd();
    let roof: Pt[];
    let low = top; // 窗户从最低的屋顶下面开始
    let peak: Pt | null = [x + w / 2, top];
    if (r < 0.4) {
      roof = [[x, top], [x + w, top]];
    } else if (r < 0.75) {
      const s = Math.min(h * 0.18, 22);
      const a = w * 0.22;
      roof = [[x, top + s], [x + a, top + s], [x + a, top], [x + w - a, top], [x + w - a, top + s], [x + w, top + s]];
      low = top + s;
    } else {
      roof = [[x, top + 12], [x + w, top]];
      low = top + 12;
      peak = null;
    }
    near.push(body(x, w, roof));
    edge.push(...roof);
    // 高楼加天线 + 航标灯
    if (peak && h > 110 && rnd() < 0.6) {
      const [px, py] = peak;
      antennas.push(pts([[px, py], [px, py - 14]]));
      beacons.push({ x: px, y: py - 14, delay: rnd() * 1.4 });
    }
    // 窗户：零星亮几盏
    for (let wy = low + 6; wy < CITY_H - 6; wy += 7) {
      for (let wx = x + 4; wx < x + w - 5; wx += 6) {
        if (rnd() < 0.05) lights.push({ x: wx, y: wy, amber: rnd() < 0.3, blink: rnd() < 0.35, delay: rnd() * 6, dur: 2 + rnd() * 4 });
      }
    }
    x += w;
  }
  return { far, near, edge: pts(edge), antennas, lights, beacons };
})();

/** 星点：位置用百分比，窗格怎么拉伸都不变形；固定种子 */
const STARS = (() => {
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: 42 }, () => ({
    x: rnd() * 100,
    y: rnd() * 100,
    r: 0.5 + rnd() * 0.8,
    cyan: rnd() < 0.2,
    blink: rnd() < 0.3,
    delay: rnd() * 5,
    dur: 3 + rnd() * 4,
  }));
})();

function Stars() {
  return (
    <svg className="connect-stars" aria-hidden="true">
      {STARS.map((s, i) => (
        <circle
          key={i}
          className={`star${s.cyan ? " cyan" : ""}${s.blink ? " blink" : ""}`}
          cx={`${s.x}%`}
          cy={`${s.y}%`}
          r={s.r}
          style={s.blink ? { animationDelay: `${s.delay}s`, animationDuration: `${s.dur}s` } : undefined}
        />
      ))}
    </svg>
  );
}

/** 地平线上的城市剪影：窄窗格裁两边，宽窗格等比放大 */
function City() {
  // 每个画面一个独立的渐变 id：同时开着几个窗格（有的被隐藏）时不会引用到别人的
  const fog = `city-fog${useId().replace(/:/g, "")}`;
  return (
    <svg className="connect-city" viewBox={`0 0 ${CITY_W} ${CITY_H}`} preserveAspectRatio="xMidYMax slice" aria-hidden="true">
      <defs>
        <linearGradient id={fog} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="city-fog-top" />
          <stop offset="1" className="city-fog-bottom" />
        </linearGradient>
      </defs>
      {CITY.far.map((p, i) => (
        <polygon key={`f${i}`} points={p} fill={`url(#${fog})`} />
      ))}
      {CITY.near.map((p, i) => (
        <polygon key={`n${i}`} className="city-near" points={p} />
      ))}
      <polyline className="city-edge" points={CITY.edge} />
      {CITY.antennas.map((p, i) => (
        <polyline key={`a${i}`} className="city-edge" points={p} />
      ))}
      {CITY.lights.map((l, i) => (
        <rect
          key={`l${i}`}
          className={`city-light${l.amber ? " amber" : ""}${l.blink ? " blink" : ""}`}
          x={l.x}
          y={l.y}
          width={3}
          height={3}
          style={l.blink ? { animationDelay: `${l.delay}s`, animationDuration: `${l.dur}s` } : undefined}
        />
      ))}
      {CITY.beacons.map((b, i) => (
        <circle key={`b${i}`} className="city-beacon" cx={b.x} cy={b.y} r={1.8} style={{ animationDelay: `${b.delay}s` }} />
      ))}
    </svg>
  );
}

/**
 * 连接/启动中的整窗格画面：星空 + 城市剪影 + 透视地面网格 + 品红地平线 + 故障效果的主机名 + 逐格加载条 + 已用时间。
 * show 变 false 时 ok（连上了）才先播一段撕裂后对焦的收尾（期间沿用最后一次的文案），失败直接收掉。
 * 终端用默认文案；对话传 robot，左侧加上全息环绕的小机器人
 */
export function ConnectScreen({ show = true, ok = false, ...props }: Props & { show?: boolean; ok?: boolean }) {
  const [mounted, setMounted] = useState(show);
  const last = useRef(props);
  if (show) last.current = props;
  useEffect(() => {
    if (show) {
      setMounted(true);
      return;
    }
    if (!ok) {
      setMounted(false);
      return;
    }
    const t = setTimeout(() => setMounted(false), LEAVE_MS);
    return () => clearTimeout(t);
  }, [show, ok]);
  if (!show && (!mounted || !ok)) return null;
  return <Screen {...last.current} leaving={!show} />;
}

function Screen({ host, label = "正在接入", detail, progress = "建立 SSH 加密通道", robot = false, leaving }: Props & { leaving: boolean }) {
  const [elapsed, setElapsed] = useState(0);
  // 收尾时计时停住
  useEffect(() => {
    if (leaving) return;
    const start = performance.now();
    const timer = setInterval(() => setElapsed(performance.now() - start), 100);
    return () => clearInterval(timer);
  }, [leaving]);

  return (
    <div className={`connect-screen${leaving ? " leaving" : ""}`} role="status" aria-label={`${label} ${host.name}`}>
      <Stars />
      <City />
      <div className="connect-floor" aria-hidden="true">
        <div className="connect-grid" />
      </div>
      <div className="connect-horizon" aria-hidden="true" />
      <div className={`connect-card ${robot ? "with-robot" : ""}`}>
        {robot && (
          <div className="boot-robot" aria-hidden="true">
            <span className="boot-ring outer" />
            <span className="boot-ring inner" />
            <span className="boot-float">
              <Logo size={84} className="logo-boot" />
            </span>
            <span className="boot-beam" />
            <span className="boot-shadow" />
          </div>
        )}
        <div className="connect-info">
          <div className="connect-label">{label}</div>
          <div className="connect-host glitch" data-text={host.name}>
            {host.name}
          </div>
          <div className="connect-addr">
            {detail ?? (
              <>
                {host.user}@{host.host}:{host.port}
                {host.jump && <span className="muted"> · 经跳板机</span>}
              </>
            )}
          </div>
          <div className="connect-progress">
            <Loading text={progress} />
            <span className="connect-timer">{(elapsed / 1000).toFixed(1)}s</span>
          </div>
        </div>
      </div>
    </div>
  );
}
