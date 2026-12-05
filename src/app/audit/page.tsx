import type { Metadata } from "next";
import { Placeholder } from "@/components/screen";

export const metadata: Metadata = { title: "Audit · Dawn" };

export default function AuditPage() {
  return (
    <Placeholder title="Audit" phase="phase 5">
      <p>
        One tamper-evident list of every approval, rejection, block, order, and limit change, with the status of
        its hash chain.
      </p>
      <p>Until then, Today&apos;s activity list shows each data refresh, backup, and restore check.</p>
    </Placeholder>
  );
}
