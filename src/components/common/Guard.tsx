// Keeps an error in one part of the window from taking down the rest. The state
// of the app lives outside of React, so showing the part again loses nothing.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { TriangleExclamationPoint } from "../icons";

interface GuardProps {
  /** What failed, as the start of a sentence: "This output". */
  what: string;
  note?: string;
  /** How the message is laid out: filling the part's place, as a line in a list, or above the window. */
  place?: "area" | "line" | "overlay";
  /** The part is shown again when this changes, e.g. with a new output. */
  retryOn?: unknown;
  /** Closes the part instead of showing it again. */
  onClose?: () => void;
  children: ReactNode;
}

export class Guard extends Component<GuardProps, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`${this.props.what} could not be shown:`, error, info.componentStack);
  }

  componentDidUpdate(previous: GuardProps) {
    if (this.state.error && previous.retryOn !== this.props.retryOn) this.setState({ error: null });
  }

  private goOn = () => {
    this.props.onClose?.();
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { what, note, place = "area", onClose } = this.props;
    return (
      <div className={`guard in-${place}`} role="alert">
        <TriangleExclamationPoint size={place === "area" ? 20 : 14} />
        <div>
          <b>{what} could not be shown.</b>
          {note && <p>{note}</p>}
          <span>{error.message}</span>
        </div>
        <button className="btn small" onClick={this.goOn}>
          {onClose ? "Close" : "Try again"}
        </button>
      </div>
    );
  }
}
