/** Public release endpoints are application defaults, not user-supplied update servers. */
export const RELEASE_REPOSITORY = 'jxb412/yunqiao.me';
export const GITHUB_RELEASE_API = `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/latest`;
export const GITHUB_RELEASE_PAGE = `https://github.com/${RELEASE_REPOSITORY}/releases/latest`;
export const OFFICIAL_UPDATE_URL = 'https://ai.haowucm.cn/pub.php?action=update';
export const OFFICIAL_SITE_ORIGIN = 'https://ai.haowucm.cn';
export const OFFICIAL_RELEASE_MANIFEST = `${OFFICIAL_SITE_ORIGIN}/releases/BUILD-MANIFEST.json`;
export const OFFICIAL_CATALOG_URL = `${OFFICIAL_SITE_ORIGIN}/pub.php?action=catalog`;
