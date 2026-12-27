import { type Rule } from "eslint"

import importPath from "./import-path"
import noComments from "./no-comments"
import noFileRelativePath from "./no-file-relative-path"

export default {
  "import-path": importPath,
  "no-comments": noComments,
  "no-file-relative-path": noFileRelativePath,
} as unknown as Record<string, Rule.RuleModule>
