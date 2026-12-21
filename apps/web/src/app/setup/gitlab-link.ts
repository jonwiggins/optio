/** The setup field is a hostname with an optional port, never a URL or path. */
export function gitlabTokenLink(input: string, offline: boolean): string | null {
  const host = input.trim() || "gitlab.com";
  if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?$/i.test(host)) return null;
  try {
    const url = new URL("https://" + host);
    if (!url.hostname || (offline && url.hostname.replace(/\.$/, "") === "gitlab.com")) return null;
    url.pathname = "/-/user_settings/personal_access_tokens";
    url.search = "?name=Optio+Agent&scopes=api,read_user,read_repository,write_repository";
    return url.href;
  } catch {
    return null;
  }
}
