import { createFileRoute, Outlet } from "@tanstack/react-router";
import { Banners } from "../../../components/Banners";

export const Route = createFileRoute("/(admin)/admin")({
  component: AdminLayout,
});

function AdminLayout() {
  return (
    <main className="flex flex-col gap-4 min-h-screen max-w-7xl mx-auto pb-4 pt-20 px-4">
      <Banners />
      <Outlet />
    </main>
  );
}
