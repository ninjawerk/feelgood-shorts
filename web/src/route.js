/**
 * Bidirectional view ↔ URL mapping for client-side routing. We hand-roll this
 * rather than pull in react-router for ~30KB worth of features we'd ignore.
 */

export function viewFromUrl(pathname) {
  if (!pathname || pathname === '/' || pathname === '/workflows') {
    return { page: 'workflows', workflowId: null };
  }
  if (pathname === '/settings') return { page: 'settings', workflowId: null };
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
    case 'settings':
      return '/settings';
    case 'workflows':
    default:
      return '/workflows';
  }
}
