import type { ReactNode } from "react";

/** Frame of the cross-agent views: a title bar like the chat's, then one readable column. */
export function ViewFrame({ title, sub, actions, children }: { title: string; sub?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="view" aria-label={title}>
      <header className="topbar">
        <div className="view-title">
          <h1>{title}</h1>
          {sub && <p>{sub}</p>}
        </div>
        {actions && <div className="topbar-right">{actions}</div>}
      </header>
      <div className="view-scroll">
        <div className="view-col">{children}</div>
      </div>
    </section>
  );
}
