import type { OfficeState } from '../office/engine/officeState.js';
import type { ToolActivity } from '../office/types.js';
import { vscode } from '../vscodeApi.js';

interface AgentSidebarProps {
  officeState: OfficeState;
  agents: number[];
  agentTools: Record<number, ToolActivity[]>;
  agentStatuses: Record<number, string>;
  selectedAgent: number | null;
}

const sidebarStyle: React.CSSProperties = {
  position: 'absolute',
  top: 8,
  right: 8,
  zIndex: 50,
  background: 'var(--pixel-bg)',
  border: '2px solid var(--pixel-border)',
  borderRadius: 0,
  padding: '6px',
  boxShadow: 'var(--pixel-shadow)',
  maxHeight: 'calc(100% - 60px)',
  overflowY: 'auto',
  minWidth: 280,
  maxWidth: 360,
};

const cardBase: React.CSSProperties = {
  padding: '8px 10px',
  cursor: 'pointer',
  borderRadius: 0,
  border: '1px solid transparent',
  marginBottom: 4,
};

const cardSelected: React.CSSProperties = {
  ...cardBase,
  border: '1px solid var(--pixel-accent)',
  background: 'var(--pixel-active-bg)',
};

function getStatusInfo(
  tools: ToolActivity[] | undefined,
  agentStatus: string | undefined,
): { color: string; label: string; toolName: string | null } {
  // Check for waiting/permission status
  if (agentStatus === 'waiting') {
    return { color: '#4ade80', label: 'waiting', toolName: null };
  }

  // Check active tools
  if (tools && tools.length > 0) {
    const active = tools.filter((t) => !t.done);
    if (active.length > 0) {
      const latest = active[active.length - 1];
      return { color: '#4ade80', label: 'active', toolName: latest.status || null };
    }
  }

  return { color: '#666', label: 'idle', toolName: null };
}

export function AgentSidebar({
  officeState,
  agents,
  agentTools,
  agentStatuses,
  selectedAgent,
}: AgentSidebarProps) {
  if (agents.length === 0) return null;

  return (
    <div style={sidebarStyle}>
      <div
        style={{
          fontSize: '16px',
          color: 'var(--pixel-text-dim)',
          padding: '2px 6px 4px',
          borderBottom: '1px solid var(--pixel-border)',
          marginBottom: 4,
        }}
      >
        Agents ({agents.length})
      </div>
      {agents.map((id) => {
        const ch = officeState.characters.get(id);
        const tools = agentTools[id];
        const status = getStatusInfo(tools, agentStatuses[id]);
        const name = ch?.folderName ?? `Agent ${id}`;
        const isSelected = selectedAgent === id;
        // Check if this is a sub-agent
        const meta = officeState.subagentMeta.get(id);
        if (meta) return null; // skip sub-agents in sidebar

        return (
          <div
            key={id}
            style={
              isSelected
                ? cardSelected
                : {
                    ...cardBase,
                    background: 'transparent',
                  }
            }
            onMouseEnter={(e) => {
              if (!isSelected) e.currentTarget.style.background = 'rgba(255, 255, 255, 0.04)';
            }}
            onMouseLeave={(e) => {
              if (!isSelected) e.currentTarget.style.background = 'transparent';
            }}
            onClick={() => vscode.postMessage({ type: 'focusAgent', id })}
          >
            {/* Row 1: status dot + name */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
              <div
                style={{
                  width: 8,
                  height: 8,
                  background: status.color,
                  flexShrink: 0,
                }}
              />
              <span
                style={{
                  fontSize: '24px',
                  color: 'var(--pixel-text)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  flex: 1,
                }}
                title={name}
              >
                {name}
              </span>
            </div>

            {/* Row 2: status + current tool */}
            <div
              style={{
                fontSize: '18px',
                color: 'var(--pixel-text-dim)',
                paddingLeft: 14,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {status.toolName ? (
                <>
                  <span style={{ color: status.color }}>{status.label}</span>
                  {' — '}
                  {status.toolName}
                </>
              ) : (
                <span style={{ color: status.color }}>{status.label}</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
