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
    console.error('Page rendering failed:', error, info);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <section className="page-section" role="alert">
        <div className="content-block">
          <h2>This page could not be displayed</h2>
          <p>{String(error.message || error)}</p>
          <div className="header-actions">
            <button type="button" className="button-primary" onClick={() => window.location.reload()}>
              Reload page
            </button>
            <a className="button-secondary" href="/dashboard">Go to dashboard</a>
          </div>
        </div>
      </section>
    );
  }
}

export default ErrorBoundary;
