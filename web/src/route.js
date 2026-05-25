/**
 * Bidirectional view ↔ URL mapping for client-side routing. We hand-roll this
 * rather than pull in react-router for ~30KB worth of features we'd ignore.
 */

export function viewFromUrl(pathname) {
  if (!pathname || pathname === '/' || pathname === '/workflows') {
    return { page: 'workflows', workflowId: null };
  }
  if (pathname === '/workflows-long') return { page: 'workflows-long', workflowId: null };
  if (pathname === '/settings') return { page: 'settings', workflowId: null };
  if (pathname === '/analytics') return { page: 'analytics', workflowId: null };
  if (pathname === '/voice') return { page: 'voice', workflowId: null };
  // Wizard stage routes: /workflow/<id>/{script|images|review|narration|compile|music|upload}
  const mStage = pathname.match(/^\/workflow\/([^/]+)\/(script|images|review|narration|compile|music|polishing|upload)\/?$/);
  if (mStage) {
    return {
      page: mStage[2],
      workflowId: decodeURIComponent(mStage[1]),
    };
  }
  const m = pathname.match(/^\/workflow\/([^/]+)\/?$/);
  if (m) {
    return { page: 'detail', workflowId: decodeURIComponent(m[1]) };
  }
  return { page: 'workflows', workflowId: null };
}

export function urlForView(view) {
  switch (view?.page) {
    case 'detail':
      return view.workflowId ? `/workflow/${encodeURIComponent(view.workflowId)}` : '/workflows';
    case 'script':
    case 'images':
    case 'review':
    case 'narration':
    case 'compile':
    case 'music':
    case 'polishing':
    case 'upload':
      return view.workflowId
        ? `/workflow/${encodeURIComponent(view.workflowId)}/${view.page}`
        : '/workflows';
    case 'settings':
      return '/settings';
    case 'analytics':
      return '/analytics';
    case 'voice':
      return '/voice';
    case 'workflows-long':
      return '/workflows-long';
    case 'workflows':
    default:
      return '/workflows';
  }
}
