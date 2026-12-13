import React from 'react';

/** Mirrors skillsRoutes.spec.tsx: the page modules are stubbed so importing the
 *  router table pulls in no page code. */
jest.mock('~/components/Auth', () => ({
  Login: () => null,
  VerifyEmail: () => null,
  Registration: () => null,
  ResetPassword: () => null,
  TwoFactorScreen: () => null,
  TwoFactorSetupScreen: () => null,
  RequestPasswordReset: () => null,
}));
jest.mock('../Marketplace', () => () => null);
jest.mock('~/components/OAuth', () => ({
  OAuthSuccess: () => null,
  OAuthError: () => null,
}));
jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../RouteErrorBoundary', () => () => null);
jest.mock('../Layouts/Startup', () => () => null);
jest.mock('../Layouts/Login', () => () => null);
jest.mock('../Dashboard', () => ({
  __esModule: true,
  default: { path: 'dashboard', element: null },
}));
jest.mock('../ShareEntry', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../ChatRoute', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../Search', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/MemoryReview', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../Root', () => ({
  __esModule: true,
  default: () => null,
}));

import { router } from '../index';

type RouteNode = {
  path?: string;
  lazy?: unknown;
  children?: RouteNode[];
};

function flatten(routes: RouteNode[]): RouteNode[] {
  return routes.flatMap((route) => [route, ...(route.children ? flatten(route.children) : [])]);
}

describe('memory-review route', () => {
  it('registers /memory-review under the Root layout with a lazy loader', () => {
    const nodes = flatten((router as unknown as { routes: RouteNode[] }).routes);
    const node = nodes.find((r) => r.path === 'memory-review');

    expect(node).toBeDefined();
    expect(typeof node?.lazy).toBe('function');
  });
});
