export default function Shipping({ quantity }) {
  return <td>{quantity >= 2 ? 'Free' : 'Standard'}</td>;
}
