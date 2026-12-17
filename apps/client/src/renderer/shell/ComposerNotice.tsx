import type { ReactNode } from "react";

export function ComposerNotice({ icon, title, detail, actions, reasonId }: {
  icon: ReactNode; title: ReactNode; detail: ReactNode; actions?: ReactNode; reasonId?: string;
}) {
  return <div className="composer-notice form-group">
    <div className="composer-notice-message">
      {icon}
      <div id={reasonId} role="status">
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
    </div>
    {actions && <div className="composer-notice-actions">{actions}</div>}
  </div>;
}
