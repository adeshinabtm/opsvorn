import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ErrorState } from './data';

/** Catches render errors in a subtree; reset by changing `resetKey` (e.g. the route path). */
/** `fallback` replaces the error card, for decorations such as floating buttons that should just disappear. */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string; fallback?: ReactNode }, { error: Error | null; key?: string }> {
  state: { error: Error | null; key?: string } = { error: null, key: this.props.resetKey };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  static getDerivedStateFromProps(props: { resetKey?: string }, state: { error: Error | null; key?: string }) {
    if (props.resetKey !== state.key) return { error: null, key: props.resetKey };
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn('UI error', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      if (this.props.fallback !== undefined) return this.props.fallback;
      const chunkError = /dynamically imported module|Importing a module script failed|Failed to fetch/i.test(this.state.error.message);
      return (
        <ErrorState
          error={chunkError ? new Error('A new version of Opsvorn is available. Reload to continue.') : this.state.error}
          onRetry={() => (chunkError ? window.location.reload() : this.setState({ error: null }))}
        />
      );
    }
    return this.props.children;
  }
}
