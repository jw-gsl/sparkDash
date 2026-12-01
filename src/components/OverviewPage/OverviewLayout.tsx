import { useMemo, type CSSProperties, type ReactNode } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronDownIcon } from "../ui/icons";
import { togglePanel, usePanelCollapsed } from "../ui/panelCollapse";
import { reconcileOrder, saveOverviewLayout, useOverviewLayout, useRegisterOverviewLayout } from "./overviewLayoutStore";

export interface OverviewBlockDef {
  id: string;
  title: string;
  /** "wide" fills its row; "small" shares a row with other small blocks. */
  size: "wide" | "small";
  /** The block draws its own title: while expanded, the controls float on its top edge instead of taking a row. */
  selfTitled?: boolean;
  node: ReactNode;
}

function SortableOverviewBlock({ block }: { block: OverviewBlockDef }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: block.id,
  });
  const key = `overview:${block.id}`;
  const collapsed = usePanelCollapsed(key);
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.55 : undefined,
    zIndex: isDragging ? 20 : undefined,
    position: "relative",
  } as CSSProperties;
  return (
    <section
      ref={setNodeRef}
      style={style}
      className={`ov-block ov-block--${block.size} ${collapsed ? "is-collapsed" : ""} ${block.selfTitled && !collapsed ? "ov-block--float" : ""}`}
      aria-label={block.title}
      data-block={block.id}
    >
      <header className="ov-block__head">
        <button
          type="button"
          className="ov-block__title"
          onClick={() => togglePanel(key)}
          aria-expanded={!collapsed}
          title={collapsed ? "Expand" : "Collapse"}
        >
          <ChevronDownIcon className={`h-3 w-3 transition-transform ${collapsed ? "-rotate-90" : ""}`} />
          <span className="ov-block__label">{block.title}</span>
        </button>
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          className="btn btn--sm btn--ghost panel-grip ov-block__grip"
          aria-label={`Drag to reorder ${block.title}`}
          title="Drag to reorder"
          style={{ cursor: "grab", touchAction: "none" }}
        >
          <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="currentColor" aria-hidden="true">
            <circle cx="9" cy="6" r="1.6" /><circle cx="15" cy="6" r="1.6" />
            <circle cx="9" cy="12" r="1.6" /><circle cx="15" cy="12" r="1.6" />
            <circle cx="9" cy="18" r="1.6" /><circle cx="15" cy="18" r="1.6" />
          </svg>
        </button>
      </header>
      {collapsed ? null : <div className="ov-block__body">{block.node}</div>}
    </section>
  );
}

/** The Overview's blocks, which the user can collapse and drag into any order (remembered per browser). */
export function OverviewLayout({ blocks }: { blocks: OverviewBlockDef[] }) {
  useRegisterOverviewLayout();
  const saved = useOverviewLayout();
  const ids = useMemo(() => reconcileOrder(blocks.map((b) => b.id), saved), [blocks, saved]);
  const byId = useMemo(() => new Map(blocks.map((b) => [b.id, b])), [blocks]);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    // Persist the full order: blocks hidden in Settings right now keep their slots.
    const queue = arrayMove(ids, from, to);
    const out: string[] = [];
    for (const id of saved ?? []) {
      if (out.includes(id)) continue;
      if (byId.has(id)) {
        const next = queue.shift();
        if (next) out.push(next);
      } else out.push(id);
    }
    saveOverviewLayout([...out, ...queue]);
  };

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={ids} strategy={rectSortingStrategy}>
        <div className="ov-blocks">
          {ids.map((id) => {
            const block = byId.get(id);
            return block ? <SortableOverviewBlock key={id} block={block} /> : null;
          })}
        </div>
      </SortableContext>
    </DndContext>
  );
}
