import { getNextAgentConnectTab } from './agent-connect-design.js';

interface AgentConnectTabsProps {
  id: string;
  label: string;
  tabs: readonly { id: string; label: string }[];
  activeIndex: number;
  onSelect: (index: number) => void;
}

export function AgentConnectTabs({
  id,
  label,
  tabs,
  activeIndex,
  onSelect,
}: AgentConnectTabsProps) {
  return (
    <div className="ov-agent-connect__tabs" role="tablist" aria-label={label}>
      {tabs.map((tab, index) => (
        <button
          key={tab.id}
          id={`${id}-tab-${index}`}
          className="ov-agent-connect__tab"
          type="button"
          role="tab"
          aria-selected={index === activeIndex}
          aria-controls={`${id}-panel`}
          tabIndex={index === activeIndex ? 0 : -1}
          onClick={() => onSelect(index)}
          onKeyDown={(event) => {
            const next = getNextAgentConnectTab(event.key, index, tabs.length);
            if (next === undefined) {
              return;
            }
            event.preventDefault();
            const buttons =
              event.currentTarget.parentElement?.querySelectorAll('button');
            buttons?.[next]?.focus();
            onSelect(next);
          }}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}
