import type { PointerEvent } from 'react';
import type { CanvasGroup } from '../../lib/contracts';

export function GroupLayer({
  groups,
  selectedGroupId,
  readOnly,
  onSelectGroup,
  onStartMoveGroup,
  onStartResizeGroup,
}: {
  groups: readonly CanvasGroup[];
  selectedGroupId: string | null;
  readOnly?: boolean;
  onSelectGroup?: (groupId: string) => void;
  onStartMoveGroup?: (groupId: string, event: PointerEvent<HTMLDivElement>) => void;
  onStartResizeGroup?: (groupId: string, event: PointerEvent<HTMLDivElement>) => void;
}) {
  if (groups.length === 0) return null;
  return <>
    {groups.map((group) => {
      const selected = selectedGroupId === group.id;
      return <div
        key={group.id}
        className={`canvas-group${selected ? ' is-selected' : ''}`}
        data-group-color={group.color}
        style={{
          transform: `translate(${group.x}px, ${group.y}px)`,
          inlineSize: `${group.width}px`,
          blockSize: `${group.height}px`,
        }}
      >
        <div
          className="canvas-group-head"
          title={readOnly ? group.title : '拖动移动编组与框内节点（按住 Alt 仅移动框）'}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.stopPropagation();
            onSelectGroup?.(group.id);
            if (!readOnly) onStartMoveGroup?.(group.id, event);
          }}
        >
          <span className="canvas-group-title">{group.title}</span>
        </div>
        {!readOnly && (
          <div
            className="canvas-group-resize"
            title="拖动调整编组大小"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.stopPropagation();
              onSelectGroup?.(group.id);
              onStartResizeGroup?.(group.id, event);
            }}
          />
        )}
      </div>;
    })}
  </>;
}
