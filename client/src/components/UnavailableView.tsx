import { Button } from "@/components/ui/button";

export default function UnavailableView() {
  return (
    <div className="space-y-3 p-6 text-center" role="alert">
      <p>This part of CheddaSplit could not load.</p>
      <Button variant="outline" onClick={() => window.location.reload()}>Reload page</Button>
    </div>
  );
}
