export function isChangeset(path: string) {
  return (
    /^\.changeset\/[^./][^/]*\.md$/u.test(path) &&
    !/^\.changeset\/(?:readme|agents|claude|gemini)\.md$/iu.test(path)
  );
}
