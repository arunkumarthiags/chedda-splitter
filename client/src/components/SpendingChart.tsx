import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from "recharts";

type Slice = { name: string; value: number; fill: string };

export default function SpendingChart({ data }: { data: Slice[] }) {
  return (
    <ResponsiveContainer width="100%" height={200}>
      <PieChart>
        <Pie
          data={data}
          cx="50%"
          cy="50%"
          innerRadius={55}
          outerRadius={85}
          paddingAngle={2}
          dataKey="value"
        >
          {data.map(entry => (
            <Cell key={entry.name} fill={entry.fill} />
          ))}
        </Pie>
        <Tooltip
          formatter={(value: number | string) => [`$${Number(value).toFixed(2)}`, ""]}
          labelFormatter={() => ""}
        />
      </PieChart>
    </ResponsiveContainer>
  );
}
