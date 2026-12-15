import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderHook } from '@testing-library/react';
import {
  useHasAccess,
  useMCPServerManager,
  useAgentCapabilities,
  useGetAgentsConfig,
} from '~/hooks';
import useSideNavLinks from '../useSideNavLinks';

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
/** The MM side panel is only ever placed into a link entry; keep the hook spec light. */
jest.mock('~/components/MemoryReview/MMSidePanel', () => ({
  default: () => null,
  __esModule: true,
}));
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
      if (permissionType === 'MEMORIES') {
        return permission === 'USE' ? memoriesUse : memoriesRead;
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

  it('opens the config side panel (no onClick) when memories access is granted', () => {
    mockAccess(true, true);
    const { result } = renderLinks();

    const entry = result.current.find((link) => link.id === 'mm-review');
    expect(entry).toBeDefined();
    expect(entry?.title).toBe('com_ui_mm_review');
    /** MM-59: a side-panel entry carries a Component and NO onClick, so the
     *  sidebar button toggles the panel instead of navigating to a route. */
    expect(entry?.Component).toBeTruthy();
    expect(entry?.onClick).toBeUndefined();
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

describe('useSideNavLinks — MM-30 distinct icons', () => {
  beforeEach(() => jest.clearAllMocks());

  it('gives the mm-review entry an icon distinct from the built-in memories Brain icon', () => {
    mockAccess(true, true);
    const { result } = renderLinks();

    const mmEntry = result.current.find((link) => link.id === 'mm-review');
    const memoriesEntry = result.current.find((link) => link.id === 'memories');
    expect(mmEntry).toBeDefined();
    expect(memoriesEntry).toBeDefined();
    /** Erik's complaint: both entries used Brain, so the rail could not tell
     *  the two memory systems apart. The MM entry must carry a DIFFERENT
     *  component reference than the built-in memories entry. */
    expect(mmEntry?.icon).toBeDefined();
    expect(mmEntry?.icon).not.toBe(memoriesEntry?.icon);
  });
});
