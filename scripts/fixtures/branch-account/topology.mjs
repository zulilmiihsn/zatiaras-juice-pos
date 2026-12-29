export const branches = ['samarinda', 'balikpapan', 'berau'];

export const publicOrigin = 'https://zatiaraspos-staging.pages.dev';

export const stagingAlias = 'https://zpos-gateway-staging.branch.test';

export const backendOrigin = (branch) => `https://${branch}.branch.test`;

export const dbBinding = (branch) => `DB_${branch.toUpperCase()}_GROUP`;
