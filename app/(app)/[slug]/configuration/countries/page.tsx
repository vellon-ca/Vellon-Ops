import { BackLink } from "@/components/configuration/BackLink";
import { CountriesPanel } from "@/components/configuration/CountriesPanel";

export default async function CountriesPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return (
    <div>
      <BackLink slug={slug} />
      <CountriesPanel slug={slug} />
    </div>
  );
}
