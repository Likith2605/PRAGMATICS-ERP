import React, { Component } from 'react';

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Authenticated application render failed:', error, info);
    if (import.meta.env.DEV) {
      console.error('[ERP render diagnostic] JavaScript stack:', error?.stack || '(no JavaScript stack)');
      console.error('[ERP render diagnostic] React component stack:', info?.componentStack || '(no component stack)');
    }
    window.dispatchEvent(new CustomEvent('erp-render-error', { detail: { error, componentStack: info?.componentStack || '' } }));
  }

  retry = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <section className="page-section" role="alert">
        <div className="content-block">
          <h2>This page could not be displayed</h2>
          <p>{String(error.message || error)}</p>
          {import.meta.env.DEV && (
            <details open>
              <summary>Development error details</summary>
              <pre className="error-boundary-stack">{error.stack || 'JavaScript stack unavailable'}</pre>
            </details>
          )}
          <div className="header-actions">
            <button type="button" className="button-primary" onClick={this.retry}>
              Retry rendering
            </button>
            <button type="button" className="button-secondary" onClick={() => window.location.reload()}>
              Reload application
            </button>
          </div>
        </div>
      </section>
    );
  }
}

export default ErrorBoundary;
