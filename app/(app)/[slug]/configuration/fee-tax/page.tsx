import { BackLink } from "@/components/configuration/BackLink";
import { FeeTaxForm } from "@/components/configuration/FeeTaxForm";

export default async function FeeTaxPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return (
    <div>
      <BackLink slug={slug} />
      <FeeTaxForm slug={slug} />
    </div>
  );
}
