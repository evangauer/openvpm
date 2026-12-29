import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { checkMessages, type MessageFiles } from "../i18n/check-messages";

const root = path.resolve(__dirname, "../messages");
const files: MessageFiles = {};
for (const language of readdirSync(root)) {
  files[language] = {};
  for (const file of readdirSync(path.join(root, language))) {
    const area = path.basename(file, ".json");
    const source = readFileSync(path.join(root, language, file), "utf8");
    files[language][area] = JSON.parse(source);
  }
}

const { problems, coverage } = checkMessages(files);
for (const { language, translated, total } of coverage) {
  console.log(`${language}: ${translated} of ${total} texts translated`);
}
for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exit(1);
