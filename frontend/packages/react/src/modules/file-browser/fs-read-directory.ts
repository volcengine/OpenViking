import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import { isAbort } from '../../shared/request/fs-errors.js';
import { type DirectorySummary } from './fs-model.js';

// VikingFS returns these complete Markdown documents for unavailable summaries.
const placeholders = {
  abstract: /^# viking:\/\/[^\r\n]* \[Directory abstract is not ready\]$/,
  overview:
    /^# viking:\/\/[^\r\n]*\r?\n\r?\n\[Directory overview is not ready\]$/,
};

/**
 * 读目录的两级摘要，各自成一个页签：L0 是摘要，L1 是总览。
 *
 * 两个接口分别请求，一个失败不影响另一个；两个都为空时仍给出两个空页签，
 * 让使用者知道目录存在但没有生成内容，而不是看到一片空白。
 *
 * Reads a directory's two summary levels, one tab each: L0 is the abstract and L1
 * the overview.
 *
 * The two endpoints are requested separately so one failing does not hide the
 * other; when both are empty the tabs still appear, so the user sees that the
 * directory exists but has no generated content instead of blank space.
 */
export async function readDirectory(
  client: OvClient,
  uri: string,
  options: OvRequestOptions,
): Promise<DirectorySummary> {
  // Preserve both errors independently: a failed summary must not block browsing.
  const basename = uri.replace(/\/$/, '').split('/').at(-1);
  const unavailableOverview = `# ${basename}\n\n[Directory overview is not ready]`;
  const read = (path: string, placeholder: (value: string) => boolean) =>
    client
      .request<string>({ method: 'GET', path, query: { uri }, options })
      .then((value) => ({
        ok: true as const,
        text:
          typeof value === 'string' &&
          !placeholder(value.trimEnd().replaceAll('\r\n', '\n'))
            ? value
            : '',
      }))
      .catch((cause: unknown) => ({ ok: false as const, cause }));

  // 两级摘要都读出来，交给目录页签：L0/L1 是它内部的一层同级切换，不是文件
  // 页签——后者回答「打开了哪些文件」，前者回答「这个目录看哪一级摘要」。
  //
  // Both levels are read and handed to the directory tab: L0/L1 is a level of
  // sibling switching inside it, not file tabs. A file tab answers "which files
  // are open"; these answer "which summary level of this directory is shown".
  const [abstractResult, overviewResult] = await Promise.all([
    read(OV_PATHS.contentAbstract, (value) =>
      placeholders.abstract.test(value),
    ),
    read(
      OV_PATHS.contentOverview,
      (value) =>
        placeholders.overview.test(value) || value === unavailableOverview,
    ),
  ]);
  // 被取消的那一级不是「没有生成」，而是「这次请求作废了」：把它当作空摘要
  // 返回，调用方就会拿着一个过期结果当成成功。取消优先于其余失败上报。
  //
  // An aborted level is not "not generated" but "this request was cancelled":
  // returning it as an empty summary would hand the caller a stale success. A
  // cancellation therefore outranks any other failure.
  const aborted = [abstractResult, overviewResult].find(
    (result) => !result.ok && isAbort(result.cause),
  );
  if (aborted && !aborted.ok) throw aborted.cause;

  const reason = (result: { ok: boolean; cause?: unknown }) =>
    result.ok
      ? undefined
      : result.cause instanceof Error
        ? result.cause.message
        : String(result.cause);

  return {
    abstract: abstractResult.ok ? abstractResult.text : '',
    overview: overviewResult.ok ? overviewResult.text : '',
    abstractError: reason(abstractResult),
    overviewError: reason(overviewResult),
  };
}
