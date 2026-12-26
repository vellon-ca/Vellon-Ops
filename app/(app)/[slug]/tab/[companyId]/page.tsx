import { CompanyTab } from "@/components/tab/CompanyTab";

export default async function CompanyTabPage({
  params,
}: {
  params: Promise<{ slug: string; companyId: string }>;
}) {
  const { slug, companyId } = await params;
  return <CompanyTab slug={slug} companyId={companyId} />;
}
