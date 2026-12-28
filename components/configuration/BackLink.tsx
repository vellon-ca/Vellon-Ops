import Link from "next/link";

export function BackLink({ slug }: { slug: string }) {
  return (
    <Link
      href={`/${slug}/configuration`}
      className="mb-4 inline-block text-sm text-zinc-400 hover:text-zinc-200"
    >
      &larr; Configuration
    </Link>
  );
}
