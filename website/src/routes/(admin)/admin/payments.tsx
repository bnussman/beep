import { useQuery } from "@tanstack/react-query";
import { useNavigate, createFileRoute } from "@tanstack/react-router";
import { keepPreviousData } from "@tanstack/react-query";
import { PaginationFooter } from "../../../components/PaginationFooter";
import { TableEmpty } from "../../../components/TableEmpty";
import { TableLoading } from "../../../components/TableLoading";
import { TableError } from "../../../components/TableError";
import { Table, Typography } from "@heroui/react";
import { orpc } from "../../../utils/orpc";
import { BasicUser } from "../../../components/BasicUser";

export const Route = createFileRoute("/(admin)/admin/payments")({
  component: Payments,
  validateSearch: (search: Record<string, string>) => ({
    page: Number(search?.page ?? 1),
  }),
});

function Payments() {
  const { page } = Route.useSearch();

  const navigate = useNavigate({ from: Route.fullPath });

  const { data, isLoading, error } = useQuery(
    orpc.payment.payments.queryOptions({
      input: { page },
      placeholderData: keepPreviousData
    }),
  );

  const setCurrentPage = (page: number) => {
    navigate({ search: { page } });
  };

  return (
    <div className="flex flex-col gap-2">
      <Typography type="h1">
        Payments
      </Typography>
      <PaginationFooter
        results={data?.results}
        pageSize={data?.pageSize}
        pages={data?.pages}
        page={page}
        onPageChange={setCurrentPage}
      />
      <Table>
        <Table.ScrollContainer>
          <Table.Content aria-label="Payments" className="min-w-225">
            <Table.Header>
              <Table.Column isRowHeader>User</Table.Column>
              <Table.Column>Product</Table.Column>
              <Table.Column>Price</Table.Column>
              <Table.Column>Store</Table.Column>
              <Table.Column>Created</Table.Column>
              <Table.Column>Expires</Table.Column>
            </Table.Header>
            <Table.Body>
            {data?.results === 0 && <TableEmpty colSpan={6} />}
            {isLoading && <TableLoading colSpan={6} />}
            {error && <TableError colSpan={6} error={error.message} />}
            {data?.payments.map((payment) => (
              <Table.Row key={payment.id}>
                <Table.Cell>
                  <BasicUser user={payment.user} />
                </Table.Cell>
                <Table.Cell>{payment.productId}</Table.Cell>
                <Table.Cell>${payment.price}</Table.Cell>
                <Table.Cell>{payment.store}</Table.Cell>
                <Table.Cell>
                  {new Date(payment.created).toLocaleString()}
                </Table.Cell>
                <Table.Cell>
                  {new Date(payment.expires).toLocaleString()}
                </Table.Cell>
              </Table.Row>
            ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
      <PaginationFooter
        results={data?.results}
        pageSize={data?.pageSize}
        pages={data?.pages}
        page={page}
        onPageChange={setCurrentPage}
      />
    </div>
  );
}
