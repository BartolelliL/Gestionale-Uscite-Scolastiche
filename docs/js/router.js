function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Parse a location hash into a normalized { route, params } descriptor.
 */
export function parseHash(hash) {
  const raw = String(hash ?? '').trim();
  const stripped = raw.replace(/^#/, '').split('?')[0].replace(/\/+$/, '');
  const path = stripped || '/';

  if (path === '/login') {
    return { route: 'login', params: {} };
  }
  if (path === '/dashboard') {
    return { route: 'member-dashboard', params: {} };
  }
  if (path === '/admin') {
    return { route: 'admin-events', params: {} };
  }
  if (path === '/admin/events/new') {
    return { route: 'admin-event-form', params: {} };
  }
  if (path === '/admin/members') {
    return { route: 'admin-members', params: {} };
  }
  if (path === '/teacher') {
    return { route: 'teacher-events', params: {} };
  }

  const teacherDetailMatch = path.match(/^\/teacher\/events\/([^/]+)$/);
  if (teacherDetailMatch) {
    return {
      route: 'teacher-event-detail',
      params: { id: safeDecode(teacherDetailMatch[1]) },
    };
  }

  const editMatch = path.match(/^\/admin\/events\/([^/]+)\/edit$/);
  if (editMatch) {
    return {
      route: 'admin-event-form',
      params: { id: safeDecode(editMatch[1]) },
    };
  }

  const detailMatch = path.match(/^\/admin\/events\/([^/]+)$/);
  if (detailMatch) {
    return {
      route: 'admin-event-detail',
      params: { id: safeDecode(detailMatch[1]) },
    };
  }

  return { route: 'home', params: {} };
}

/**
 * Navigate using hash-based routing so GitHub Pages reloads never 404.
 */
export function navigate(path) {
  const raw = String(path ?? '').trim();
  const normalized = raw.startsWith('#')
    ? raw
    : `#${raw.startsWith('/') ? raw : `/${raw}`}`;
  if (window.location.hash !== normalized) {
    window.location.hash = normalized;
  }
}
