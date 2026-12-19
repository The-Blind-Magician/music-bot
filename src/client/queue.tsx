import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { PlayerQueueEntry } from "../contract";
import { CloseIcon, GripIcon, NoteIcon, PlayIcon } from "./icons";
import { useUserName } from "./store";

type QueueRowProps = {
  item: PlayerQueueEntry;
  isBusy: boolean;
  canJump: boolean;
  canRemove: boolean;
  canReorder: boolean;
  onJump: (position: number) => void;
  onRemove: (position: number) => void;
};

const QueueRow = ({
  item,
  isBusy,
  canJump,
  canRemove,
  canReorder,
  onJump,
  onRemove,
}: QueueRowProps) => {
  const addedBy = useUserName(item.invokerUserId);
  const {
    attributes, listeners, setNodeRef, setActivatorNodeRef,
    transform, transition, isDragging,
  } = useSortable({
    id: item.id,
    disabled: isBusy || !canReorder,
  });

  return (
    <li
      ref={setNodeRef}
      className={`mb-row${isDragging ? " mb-row-dragging" : ""}`}
      style={{ transform: CSS.Transform.toString(transform), transition }}
    >
      <button
        ref={setActivatorNodeRef}
        type="button"
        className="mb-ctrl mb-row-grip"
        disabled={!canReorder}
        title="Drag to reorder; use Space and arrow keys to reorder with the keyboard"
        {...attributes}
        {...listeners}
        aria-disabled={isBusy || !canReorder}
        aria-label={`Reorder ${item.label}, position ${item.position}`}
      >
        <GripIcon />
      </button>
      <div className="mb-row-lead">
        <span className="mb-row-num">{item.position}</span>
        <button
          type="button"
          className="mb-ctrl mb-row-play"
          title="Play now"
          aria-label={`Play ${item.label} now`}
          disabled={isBusy || !canJump}
          onClick={() => onJump(item.position)}
        >
          <PlayIcon size={14} />
        </button>
      </div>

      <div className="mb-row-art">
        {item.thumbnailUrl ? <img src={item.thumbnailUrl} alt="" loading="lazy" /> : <NoteIcon size={18} />}
      </div>

      <div className="mb-row-details">
        <div className="mb-row-label">
          {item.url ? (
            <a className="mb-link" href={item.url} target="_blank" rel="noopener noreferrer">{item.label}</a>
          ) : item.label}
        </div>
        {addedBy ? <div className="mb-row-meta">Added by {addedBy}</div> : null}
      </div>

      <button
        type="button"
        className="mb-ctrl mb-row-remove"
        title="Remove from queue"
        aria-label={`Remove ${item.label} from the queue`}
        disabled={isBusy || !canRemove}
        onClick={() => onRemove(item.position)}
      >
        <CloseIcon />
      </button>
    </li>
  );
};

type QueueProps = {
  queue: PlayerQueueEntry[];
  isBusy: boolean;
  canJump: boolean;
  canRemove: boolean;
  canClear: boolean;
  canReorder: boolean;
  onJump: (position: number) => void;
  onRemove: (position: number) => void;
  onClear: () => void;
  onReorder: (itemId: string, targetId: string) => void;
};

const Queue = ({
  queue,
  isBusy,
  canJump,
  canRemove,
  canClear,
  canReorder,
  onJump,
  onRemove,
  onClear,
  onReorder,
}: QueueProps) => {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id || isBusy || !canReorder) return;
    if (typeof active.id !== "string" || typeof over.id !== "string") return;
    onReorder(active.id, over.id);
  };

  const labelFor = (id: string | number) =>
    queue.find((item) => item.id === id)?.label ?? "Track";
  const positionFor = (id: string | number) =>
    queue.findIndex((item) => item.id === id) + 1;

  return (
    <div className="mb-section">
      <div className="mb-section-head">
        <span className="mb-section-title">Next up</span>
        <div className="mb-section-actions">
          <span className="mb-section-count">
            {queue.length === 1 ? "1 track" : `${queue.length} tracks`}
          </span>
          <button
            type="button"
            className="mb-ctrl mb-section-clear"
            title="Clear Queue"
            aria-label="Clear Queue"
            disabled={isBusy || !canClear || queue.length === 0}
            onClick={onClear}
          >
            <CloseIcon />
          </button>
        </div>
      </div>

      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={handleDragEnd}
        accessibility={{
          screenReaderInstructions: {
            draggable: "To reorder a track, press Space, then use the arrow keys to move it. Press Space to drop or Escape to cancel.",
          },
          announcements: {
            onDragStart: ({ active }) => `Picked up ${labelFor(active.id)}.`,
            onDragOver: ({ active, over }) => over
              ? `${labelFor(active.id)} is at position ${positionFor(over.id)} of ${queue.length}.`
              : `${labelFor(active.id)} is no longer over the queue.`,
            onDragEnd: ({ active, over }) => over
              ? `Dropped ${labelFor(active.id)} at position ${positionFor(over.id)} of ${queue.length}.`
              : `Reordering ${labelFor(active.id)} cancelled.`,
            onDragCancel: ({ active }) => `Reordering ${labelFor(active.id)} cancelled.`,
          },
        }}
      >
        <SortableContext items={queue.map((item) => item.id)} strategy={verticalListSortingStrategy}>
          <ol className="mb-list">
            {queue.map((item) => (
              <QueueRow
                key={item.id}
                item={item}
                isBusy={isBusy}
                canJump={canJump}
                canRemove={canRemove}
                canReorder={canReorder && queue.length > 1}
                onJump={onJump}
                onRemove={onRemove}
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
    </div>
  );
};

export { Queue };
