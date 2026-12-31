import { Block, ChatState, Item, itemText } from "./chatModel";
import { ChatMessage, CompactDivider, isToolOnly, TeamCard, ToolGroup } from "./ChatParts";
import { TurnChanges } from "./review";
import { copyText } from "./copy";
import { HostTz } from "./hostTime";
import { useMinimal } from "./theme";

/** 能收进折叠组的块：工具调用（待办清单除外）和思考过程 */
const foldable = (b: Block) => b.type === "thinking" || (b.type === "tool_use" && b.name !== "TodoWrite");

/** 总是自成一段的开头（不会并进前面的工具组）：从这里开始渲染，后面的分组不变 */
export const startsRun = (item: Item) => item.kind !== "assistant" || (item.blocks.length > 0 && !foldable(item.blocks[0]));

/**
 * 一条回复里文字和工具调用混着（「先说一句，再连调几个工具」）：按块切成几段，工具那段才能和前后的工具调用并到一组。
 * 原 key 给第一段文字（搜索命中、跳转按它找），其余段加后缀；结束标记只留在最后一段
 */
function splitMixed(item: Item): Item[] {
  if (item.kind !== "assistant" || !item.blocks.some((b) => b.type === "tool_use" && foldable(b)) || item.blocks.every(foldable)) return [item];
  const parts: Block[][] = [];
  item.blocks.forEach((b, i) => {
    if (i > 0 && foldable(b) === foldable(item.blocks[i - 1])) parts[parts.length - 1].push(b);
    else parts.push([b]);
  });
  const main = Math.max(0, parts.findIndex((p) => !p.every(foldable)));
  return parts.map((blocks, i) => ({ ...item, key: i === main ? item.key : `${item.key}#${i}`, blocks, done: i === parts.length - 1 ? item.done : undefined }));
}

/**
 * 把要显示的消息切成段：连续只含工具调用的（含混合回复里切出来的工具段）成一段，其余每条一段；
 * 一段里有两次及以上工具调用就折叠显示（调用方判断）。
 * role：这一段要不要显示角色标（连续的回复只在第一条上显示）
 */
function groupToolRuns(items: Item[], from: number) {
  const runs: { item: Item; idx: number; role: boolean }[][] = [];
  for (let i = from; i < items.length; i++) {
    splitMixed(items[i]).forEach((item, part) => {
      const entry = { item, idx: i, role: part === 0 && items[i - 1]?.kind !== items[i].kind };
      const last = runs[runs.length - 1];
      if (isToolOnly(item) && last && isToolOnly(last[last.length - 1].item)) last.push(entry);
      else runs.push([entry]);
    });
  }
  return runs;
}

/** 消息列表（从 shownFrom 起）：系统提示行、你的消息、Claude 的回复，连续的工具调用折叠成组 */
export function ChatItemList(p: {
  state: ChatState;
  shownFrom: number;
  tz: HostTz | null;
  matches: string[];
  currentMatch: string | null;
  /** 每一轮（按这轮最后一条回复的 key）改了哪些文件 */
  changesByTurn: Map<string, TurnChanges>;
  onMenu: (e: React.MouseEvent<HTMLElement>, item: Item) => void;
  /** 看大图：list 为左右切换的范围 */
  onImage: (src: string, list: string[]) => void;
  onReview: (changes: TurnChanges) => void;
}) {
  const { state, matches, currentMatch, changesByTurn } = p;
  const minimal = useMinimal();

  /** 一条消息：系统提示行，或你的消息 / Claude 的回复 */
  const renderItem = (item: Item, showRole: boolean) => {
    const hit = matches.includes(item.key) ? (item.key === currentMatch ? " search-current" : " search-hit") : "";
    if (item.kind === "system") {
      if (item.team) return <TeamCard key={item.key} itemKey={item.key} hit={hit} msgs={item.team} tz={p.tz} />;
      if (item.compact && minimal) return <CompactDivider key={item.key} itemKey={item.key} hit={hit} compact={item.compact} />;
      return (
        <div key={item.key} data-key={item.key} className={`chat-system ${item.tone}${hit}`}>
          {item.text}
        </div>
      );
    }
    return (
      <ChatMessage
        key={item.key}
        item={item}
        showRole={showRole}
        hit={hit}
        tz={p.tz}
        results={state.results}
        subs={state.subs}
        tasks={state.tasks}
        onMenu={(e) => p.onMenu(e, item)}
        onCopy={() => copyText(itemText(item))}
        onImage={(src) =>
          // 左右切换范围：整段对话里的图
          p.onImage(src, state.items.flatMap((it) => (it.kind === "system" ? [] : it.blocks.flatMap((b) => (b.type === "image" ? [b.src] : [])))))
        }
        // 混合回复切出来的段 key 带 #序号，按整条回复找
        changes={item.kind === "assistant" && item.done ? changesByTurn.get(item.key.split("#")[0]) : undefined}
        onReview={() => {
          const changes = changesByTurn.get(item.key.split("#")[0]);
          if (changes) p.onReview(changes);
        }}
      />
    );
  };

  return (
    <>
      {groupToolRuns(state.items, p.shownFrom).map((run) => {
        // 同一条回复里并行发的几个工具调用（合并成一条消息）也要折叠：按工具调用数算，不按消息条数
        const first0 = run[0].item;
        const calls = first0.kind === "assistant" ? first0.blocks.filter((b) => b.type === "tool_use").length : 0;
        if (run.length > 1 || (isToolOnly(first0) && calls > 1)) {
          const first = run[0].item;
          return (
            <ToolGroup
              key={first.key}
              items={run.map((r) => r.item as Extract<Item, { kind: "assistant" }>)}
              showRole={run[0].role}
              results={state.results}
              tasks={state.tasks}
              // 切出来的工具段 key 带 #序号，命中按整条回复算
              forceOpen={run.some((r) => r.item.key.split("#")[0] === currentMatch)}
            >
              {run.map((r) => renderItem(r.item, false))}
            </ToolGroup>
          );
        }
        // 连续的多条回复（文字、工具调用…）只在第一条上显示角色标
        return renderItem(run[0].item, run[0].role);
      })}
    </>
  );
}
