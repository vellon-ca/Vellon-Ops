import Link from "next/link";
import { requirePlatformOwner } from "@/lib/auth/guard";
import { loadSpoke } from "@/lib/connectors/spoke";

// A new setting is a row here and a folder beside this file.
export default async function ConfigurationPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  await requirePlatformOwner();
  const { slug } = await params;
  const spoke = await loadSpoke(slug);
  const here = `${spoke.name} only`;
  const rows = [
    {
      path: "invoice-details",
      label: "Invoice details",
      hint: "Vellon's name, numbers, address and payment instructions on invoices",
      scope: "All projects",
    },
    {
      path: "fee-tax",
      label: "Tax on Vellon's fee",
      hint: "The date Vellon starts charging GST/HST on its fee",
      scope: here,
    },
    {
      path: "countries",
      label: "Countries",
      hint: "Where new taxi companies can be added, and what is left to do in each country",
      scope: here,
    },
  ];
  return (
    <div className="max-w-2xl">
      <h1 className="text-xl font-semibold text-zinc-100">Configuration</h1>
      <ul className="mt-6 divide-y divide-zinc-800 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
        {rows.map((r) => (
          <li key={r.path}>
            <Link
              href={`/${slug}/configuration/${r.path}`}
              className="flex items-center justify-between gap-4 px-5 py-4 transition-colors hover:bg-zinc-800/50"
            >
              <span>
                <span className="block text-sm font-medium text-zinc-100">{r.label}</span>
                <span className="mt-0.5 block text-sm text-zinc-400">{r.hint}</span>
              </span>
              <span className="flex shrink-0 items-center gap-3 text-xs text-zinc-400">
                {r.scope}
                <span aria-hidden="true" className="text-base">&rsaquo;</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
