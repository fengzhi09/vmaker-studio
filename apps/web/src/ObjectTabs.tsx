import { useId, type ReactNode } from 'react';

const scopes = { box: '选框内', page: '页面内' };
export type ObjectScope = keyof typeof scopes;

export function ObjectTabs({ scope, select, children, empty }: {
  scope: ObjectScope; select(scope: ObjectScope): void; children: ReactNode; empty: boolean;
}) {
  const id = useId();
  const keys = Object.keys(scopes) as ObjectScope[];
  return <>
    <div className="objectTabs" role="tablist" aria-label="对象范围">
      {keys.map(key => <button key={key} id={id + key} type="button" role="tab"
        tabIndex={scope === key ? 0 : -1} aria-selected={scope === key}
        onClick={() => select(key)}
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'Home' ? 'box' : event.key === 'End' ? 'page' : key === 'box' ? 'page' : 'box';
          select(next);
          document.getElementById(id + next)?.focus();
        }}>{scopes[key]}</button>)}
    </div>
    {keys.map(key => <div key={key} role="tabpanel" aria-labelledby={id + key} hidden={scope !== key}
      tabIndex={scope === key && empty ? 0 : undefined}>
      {scope === key && children}
    </div>)}
  </>;
}
