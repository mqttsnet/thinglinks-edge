import type { SameShape } from '../../core.ts';
import type zh from '../zh-CN/about.ts';

const about: SameShape<typeof zh> = {
  title: 'About',
  productLoading: 'Loading product information',
  versionUnavailable: 'Version information unavailable',
  versionLoading: 'Loading version',
  releaseHistory: 'Release history',
  projectHome: 'Project home',
  communityDescription: 'Learn about the community, products and latest news',
  repository: 'Source repository',
  docs: 'Documentation',
  docsDescription: 'Installation, configuration and user guides',
  issues: 'Feedback',
  issuesDescription: 'Report a problem or make a suggestion',
  releases: {
    title: 'Release history',
    loadFailed: 'Release history is temporarily unavailable. Try again later.',
    installed: 'Installed: v{version}',
    installedUnknown: 'Installed version unknown',
    releasesPage: 'GitHub releases',
    loading: 'Loading releases',
    empty: 'No releases published on GitHub yet',
    source: 'From {repository}; showing the latest {count} releases.',
    prerelease: 'Pre-release',
    details: 'Release details',
    noNotes: 'No release notes for this version yet.',
    truncated: 'The notes are long. Open the release details for the full text.',
    installedNotes: 'Notes for the installed version · v{version}',
  },
};

export default about;
