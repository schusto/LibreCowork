import React from 'react';
import { renderHook } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import useSideNavLinks from '../useSideNavLinks';
import { useHasAccess } from '~/hooks';
import { useAgentCapabilities, useGetAgentsConfig } from '~/hooks/Agents';
import { useMCPServerManager } from '~/hooks/MCP';

jest.mock('~/hooks', () => ({
  useHasAccess: jest.fn(),
  useMCPServerManager: jest.fn(),
  useGetAgentsConfig: jest.fn(),
  useAgentCapabilities: jest.fn(),
}));
/** The accordion components pull in the whole prompts/skills trees; the hook
 *  under test only ever puts them into link entries. */
jest.mock('~/components/Prompts', () => ({ PromptsAccordion: () => null }));
jest.mock('~/components/Skills', () => ({ SkillsAccordion: () => null }));
jest.mock('~/lib/assets/lazy', () => ({
  lazyWithRecovery: (load: () => Promise<{ default: unknown }>) => load,
}));

const mockUseHasAccess = useHasAccess as jest.Mock;
const mockUseMCPServerManager = useMCPServerManager as jest.Mock;
const mockUseGetAgentsConfig = useGetAgentsConfig as jest.Mock;
const mockUseAgentCapabilities = useAgentCapabilities as jest.Mock;

/** Grants nothing by default so a test can grant just the memories pair and
 *  observe the mm-review entry appear or disappear with it. */
function mockAccess(memoriesUse: boolean, memoriesRead: boolean) {
  mockUseHasAccess.mockImplementation(
    ({ permissionType, permission }: { permissionType: string; permission: string }) => {
      if (permissionType === 'memories') {
        return permission === 'use' ? memoriesUse : memoriesRead;
      }
      return false;
    },
  );
  mockUseMCPServerManager.mockReturnValue({ availableMCPServers: null });
  mockUseGetAgentsConfig.mockReturnValue({ agentsConfig: undefined });
  mockUseAgentCapabilities.mockReturnValue({ skillsEnabled: false });
}

/** The hook reads router context (useNavigate), so it needs a router. */
const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <MemoryRouter>{children}</MemoryRouter>
);

const renderLinks = () =>
  renderHook(
    () =>
      useSideNavLinks({
        keyProvided: false,
        interfaceConfig: {},
        endpointsConfig: {},
        includeHidePanel: false,
      }),
    { wrapper },
  );

describe('useSideNavLinks — mm-review entry', () => {
  beforeEach(() => jest.clearAllMocks());

  it('links to the routed page with onClick when memories access is granted', () => {
    mockAccess(true, true);
    const { result } = renderLinks();

    const entry = result.current.find((link) => link.id === 'mm-review');
    expect(entry).toBeDefined();
    expect(entry?.title).toBe('com_ui_mm_review');
    /** A routed page navigates; it must NOT carry a panel Component. */
    expect(entry?.Component).toBeUndefined();
    expect(typeof entry?.onClick).toBe('function');
  });

  it('omits the entry when memories USE access is missing', () => {
    mockAccess(false, true);
    const { result } = renderLinks();
    expect(result.current.find((link) => link.id === 'mm-review')).toBeUndefined();
  });

  it('omits the entry when memories READ access is missing', () => {
    mockAccess(true, false);
    const { result } = renderLinks();
    expect(result.current.find((link) => link.id === 'mm-review')).toBeUndefined();
  });
});
