import { Component, type ReactNode } from "react";
import { m } from "../i18n/locales/chrome";

/** Last-resort boundary: show the error instead of a blank window. */
export default class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error("GitDiff crashed:", error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash">
        <h2>{m.t("crashTitle")}</h2>
        <pre className="selectable">{String(error.stack || error.message || error)}</pre>
        <button className="btn btn-primary" onClick={() => this.setState({ error: null })}>{m.t("crashRetry")}</button>{" "}
        <button className="btn" onClick={() => window.location.reload()}>{m.t("crashReload")}</button>
      </div>
    );
  }
}
