import { fail, ok, rejected, sha256, utf8 } from "./common.ts";
import type { Outcome } from "./types.ts";
import type { Pin, StorageAdapter } from "./ports.ts";
import type { Journal } from "./journal.ts";

function writeStone(storage: StorageAdapter, pin: Pin) {
  storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS tombstone(organization TEXT NOT NULL, canvas TEXT NOT NULL, workbook TEXT NOT NULL)",
  );
  storage.sql.exec("DELETE FROM tombstone");
  storage.sql.exec("INSERT INTO tombstone VALUES (?,?,?)", pin.organization, pin.canvas, pin.artifact);
}
export function stone(storage: StorageAdapter): Pin | null {
  if (!storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tombstone'").toArray().length)
    return null;
  return storage.sql.exec<Pin>("SELECT organization,canvas,workbook AS artifact FROM tombstone").toArray()[0] ?? null;
}
export async function mark(storage: StorageAdapter, pin: Pin) {
  await storage.exclusive(async () => {
    if (!stone(storage)) storage.atomic(() => writeStone(storage, pin));
    await storage.flush();
  });
}
export class Lifecycle<S> {
  journal: Journal<S>;
  reset: () => void;
  awake = false;
  constructor(journal: Journal<S>, reset: () => void) {
    this.journal = journal;
    this.reset = reset;
  }
  private async erase(pin: Pin) {
    this.reset();
    await this.journal.storage.deleteAll();
    await this.journal.persist(() => writeStone(this.journal.storage, pin));
  }
  private async destroy(pin: Pin, created: boolean) {
    const j = this.journal;
    if (created && !j.has("destroying"))
      await j.persist(() => {
        j.sql.exec("CREATE TABLE destroying(organization TEXT NOT NULL, canvas TEXT NOT NULL, workbook TEXT NOT NULL)");
        j.sql.exec("INSERT INTO destroying VALUES (?,?,?)", pin.organization, pin.canvas, pin.artifact);
      });
    await j.storage.registry(pin.artifact).markTombstone(pin);
    await this.erase(pin);
    return ok({ destroyed: true });
  }
  private async wake(artifact: string) {
    const j = this.journal;
    if (!this.awake && !stone(j.storage)) {
      if (j.has("destroying")) {
        const pin = j.sql.exec<Pin>("SELECT organization,canvas,workbook AS artifact FROM destroying").one();
        await this.destroy(pin, true);
      } else if (!j.meta()) {
        const pin = await j.storage.registry(artifact).tombstonePin();
        if (pin) await this.erase(pin);
      }
    }
    this.awake = true;
  }
  async run(pin: Pin, method: string, step: () => Promise<Outcome<unknown>>): Promise<Outcome<unknown>> {
    const j = this.journal;
    return j.storage.exclusive(async () => {
      try {
        await this.wake(pin.artifact);
        const deleted = stone(j.storage);
        const owner = deleted ?? j.meta();
        if (
          owner &&
          (owner.organization !== pin.organization ||
            owner.canvas !== pin.canvas ||
            ("workbook" in owner ? owner.workbook : owner.artifact) !== pin.artifact)
        )
          return fail("TenantMismatch");
        if (deleted) return method === "destroy" ? ok({ destroyed: true }) : fail("Deleted");
        if (method === "destroy") return await this.destroy(pin, !!owner);
        return await step();
      } catch (error) {
        this.awake = false;
        this.reset();
        return rejected(error);
      }
    });
  }
  async fork(
    source: Pin,
    target: Pin,
    requestId: number,
    at: string | undefined,
    read: () => Promise<Outcome<unknown>>,
    load: (value: unknown, key: string) => Promise<Outcome<unknown>>,
    exists = "ArtifactExists",
  ) {
    const key = await sha256(
      utf8.encode(
        JSON.stringify([
          source.artifact,
          source.organization,
          source.canvas,
          requestId,
          at ?? null,
          target.artifact,
          target.organization,
          target.canvas,
        ]),
      ),
    );
    const settle = (step: () => Promise<Outcome<unknown>>) =>
      this.run(target, "fork", async () => {
        const meta = this.journal.meta();
        if (!meta) return step();
        return meta.format === "fork" && meta.digest === key ? ok(JSON.parse(meta.value)) : fail(exists);
      });
    const first = await settle(async () => ok(null));
    if (!first.ok || first.value !== null) return first;
    const image = await read();
    if (!image.ok) return image;
    return settle(() => load(image.value, key));
  }
}
