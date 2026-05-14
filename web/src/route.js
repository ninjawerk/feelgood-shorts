/**
 * Bidirectional view ↔ URL mapping for client-side routing. We hand-roll this
 * rather than pull in react-router for ~30KB worth of features we'd ignore.
 */

export function viewFromUrl(pathname) {
  if (!pathname || pathname === '/' || pathname === '/workflows') {
    return { page: 'workflows', workflowId: null };
  }
  if (pathname === '/settings') return { page: 'settings', workflowId: null };
  // Wizard stage routes: /workflow/<id>/{script|images|narration|compile|upload}
  const mStage = pathname.match(/^\/workflow\/([^/]+)\/(script|images|narration|compile|upload)\/?$/);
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
    case 'narration':
    case 'compile':
    case 'upload':
      return view.workflowId
        ? `/workflow/${encodeURIComponent(view.workflowId)}/${view.page}`
        : '/workflows';
    case 'settings':
      return '/settings';
    case 'workflows':
    default:
      return '/workflows';
  }
}
