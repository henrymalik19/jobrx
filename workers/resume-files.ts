import { mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Saves a resume PDF for one form to attach, each in a folder of its own, under the name the employer sees.
 *
 * A form reads its attached file again when it is submitted, and Chrome refuses the submit
 * (net::ERR_UPLOAD_FILE_CHANGED) if the file changed since. Every resume used to be saved as the same
 * "<name> Resume.pdf", so filling the next application overwrote the one a waiting form had attached.
 *
 * @param dir - The runner's folder for resumes (removed when it stops).
 */
export function resumeSaver(dir: string) {
  return async (pdf: Uint8Array, fileName: string): Promise<string> => {
    const own = await mkdtemp(path.join(dir, "r-"));
    const file = path.join(own, fileName.replace(/[^\w .-]/g, "") || "Resume.pdf");
    await writeFile(file, pdf);
    return file;
  };
}
